import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { LoadSkillsResult } from "@earendil-works/pi-coding-agent";
import type { PermissionConfirm, PermissionModeRef } from "@gyoungwe/drone-contracts/permissions";
import {
	type BundledExtensionPackage,
	bundledExtensionPaths,
	bundledSkillPaths,
	harnessPackage,
} from "../extensions/bundled";
import { createLogger } from "../log";
import type { PermissionGate } from "../permissions/gate";
import { placeFinalPermissionCheckLast } from "../permissions/host-gate";
import { replyLanguagePrompt } from "../reply-language";
import type { AskGate } from "../session/ask-gate";
import { bundledWinsOptions, insidePath } from "../session-engine/package-allowlist";
import type {
	EventBus,
	InlineExtension,
	LoadExtensionsResult,
	ProjectTrustStore,
} from "../session-engine/sdk";
import { DefaultResourceLoader, getAgentDir, loadSkills, SettingsManager } from "../session-engine/sdk";
import { resolveProjectTrust, type TrustOptionInternal } from "./trust";

const log = createLogger("backend");

/** 内置扩展注册编排（cwd + 会话的 confirm 通道 + 权限模式引用拼装 todo-reminder/权限门控/视觉代理；开关逻辑在调用方） */
export type ExtensionFactoryBuilder = (
	cwd: string,
	confirm: PermissionConfirm | undefined,
	modeRef?: PermissionModeRef,
) => InlineExtension[];

const realpathNative = realpathSync.native ?? realpathSync;

function canonicalizeForContainment(filePath: string): string {
	const resolved = resolve(filePath);
	const missing: string[] = [];
	let cur = resolved;
	while (!existsSync(cur)) {
		const parent = dirname(cur);
		if (parent === cur) return resolved;
		missing.push(basename(cur));
		cur = parent;
	}
	try {
		const base = realpathNative(cur);
		return missing.length ? join(base, ...missing.reverse()) : base;
	} catch {
		return resolved;
	}
}

function isInsideCanonical(root: string, target: string): boolean {
	if (!root.trim() || !target.trim() || !isAbsolute(target)) return false;
	return insidePath(canonicalizeForContainment(root), canonicalizeForContainment(target));
}

/** True when `file` sits directly in `cwd` or in an ancestor directory without escaping via symlink. */
function isOnAncestorChain(cwd: string, file: string): boolean {
	if (!file.trim() || !isAbsolute(file)) return false;
	const resolvedFile = resolve(file);
	const lexicalDir = dirname(resolvedFile);
	const resolvedCwd = resolve(cwd);
	const canonicalCwd = canonicalizeForContainment(cwd);
	if (!insidePath(lexicalDir, resolvedCwd) && !insidePath(lexicalDir, canonicalCwd)) return false;
	const canonicalLexicalDir = canonicalizeForContainment(lexicalDir);
	const canonicalFile = canonicalizeForContainment(resolvedFile);
	const canonicalDir = dirname(canonicalFile);
	if (canonicalDir !== canonicalLexicalDir) return false;
	const redirectedInDir = canonicalFile !== join(canonicalLexicalDir, basename(resolvedFile));
	if (redirectedInDir && !basename(canonicalFile).toLowerCase().endsWith(".md")) return false;
	return insidePath(canonicalDir, canonicalCwd);
}

/**
 * Context files a session may load. User-global (`agentDir`) files always stay. A trusted project keeps
 * Pi's native chain: `cwd` and every ancestor directory up to the filesystem root (monorepo root,
 * `~/AGENTS.md`). An untrusted project fails closed and keeps only the user-global files.
 */
export function filterProjectAgentsFiles(
	files: readonly { path: string; content: string }[],
	cwd: string,
	agentDir: string,
	projectTrusted = true,
): Array<{ path: string; content: string }> {
	return files.filter(
		(file) =>
			isContextFile(file.path) &&
			(isInsideCanonical(agentDir, file.path) ||
				(projectTrusted && (isInsideCanonical(cwd, file.path) || isOnAncestorChain(cwd, file.path)))),
	);
}

const CONTEXT_FILE_NAMES = new Set(["agents.md", "agents.override.md", "claude.md"]);

/** Both the listed name and the file it resolves to must be a context file (no AGENTS.md -> .env). */
function isContextFile(file: string): boolean {
	if (!file.trim() || !isAbsolute(file) || !CONTEXT_FILE_NAMES.has(basename(file).toLowerCase()))
		return false;
	try {
		return CONTEXT_FILE_NAMES.has(basename(realpathSync(file)).toLowerCase());
	} catch {
		return false;
	}
}

/**
 * 项目资源加载器（对齐 CLI main.js:533-570 的两阶段加载）：
 * 先 projectTrusted=false 只加载用户级资源 → 解析项目信任 → 按结果重载。
 * 不信任时项目级 settings/extensions/skills/prompts/themes 不加载。
 */
type DesktopIntegration = NonNullable<
	ConstructorParameters<typeof ProjectResourceLoader>[0]["desktopIntegration"]
>;
/** ProjectResourceLoader.load 的会话选项（主 bot 的角色、工作方案等）。 */
type TrustLoadOptions = {
	loadHarness?: boolean;
	askTrust?: boolean;
	gate?: PermissionGate;
	askGate?: AskGate;
	confirm?: PermissionConfirm;
	modeRef?: PermissionModeRef;
	extensionFactories?: InlineExtension[];
	/** Optional override applied to loaded extensions before bundled-wins filtering. */
	extensionsOverride?: (base: LoadExtensionsResult) => LoadExtensionsResult;
	/** Optional override applied to loaded skills after bundled-wins filtering (e.g. main bot removedSkills). */
	skillsOverride?: (base: LoadSkillsResult) => LoadSkillsResult;
	/** Appended after every other system prompt section (main bot role). */
	appendSystemPrompt?: readonly string[];
	/** Extra skill files for this session only (the main bot's verified playbooks). */
	skillPaths?: readonly string[];
};

export function desktopLoaderOptions(
	integration: DesktopIntegration | undefined,
	_cwd?: string,
	bundled: readonly BundledExtensionPackage[] = [],
) {
	if (!integration) return {};
	const { extensionPackageRoots: _roots, getAdditionalSkillPaths: _getDynamicSkills, ...rest } = integration;
	// Bundled pure Pi extensions load every declared entry (full + read-only) like plain Pi packages.
	// The UI language can change between sessions; read it on every (re)load.
	return {
		...rest,
		additionalExtensionPaths: [
			...(rest.additionalExtensionPaths ?? []),
			...bundledExtensionPaths(bundled, "main"),
		],
		additionalSkillPaths: [...(rest.additionalSkillPaths ?? []), ...bundledSkillPaths(bundled)],
		// File memory and its index belong to pi-core.
		appendSystemPrompt: [...rest.appendSystemPrompt, ...replyLanguagePrompt()],
	};
}

/**
 * Windows: Git Bash runs native programs whose output follows the console code page (CP936 on
 * Chinese systems), which the shell tool decodes as UTF-8 → mojibake. Switch the code page to
 * UTF-8 before each bash command, in memory only (the user's pi settings are never written).
 * The powershell tool already forces UTF-8 output itself.
 */
export const WINDOWS_UTF8_SHELL_PREFIX = "chcp.com 65001 >/dev/null 2>&1";
export function useUtf8WindowsShell<T extends Pick<SettingsManager, "getShellCommandPrefix">>(
	settings: T,
	platform: NodeJS.Platform = process.platform,
): T {
	if (platform !== "win32") return settings;
	const original = settings.getShellCommandPrefix.bind(settings);
	settings.getShellCommandPrefix = () => {
		const prefix = original();
		return prefix?.includes(WINDOWS_UTF8_SHELL_PREFIX)
			? prefix
			: [WINDOWS_UTF8_SHELL_PREFIX, prefix].filter(Boolean).join("\n");
	};
	return settings;
}

export class ProjectResourceLoader {
	constructor(
		private readonly deps: {
			trustStore: ProjectTrustStore;
			/** 信任未决时弹窗询问（TrustGate.ask） */
			ask: (cwd: string, options: TrustOptionInternal[]) => Promise<number | undefined>;
			/** 是否存在信任 UI 处理器（无 UI 时 ask 一律视为不信任） */
			canAsk: () => boolean;
			/** 按会话的 confirm 通道拼装内置扩展（开关逻辑在调用方） */
			buildExtensions: ExtensionFactoryBuilder;
			/** The host's event bus for one load (pi.events of every extension in it). */
			createEventBus?: (
				cwd: string,
				bridge?: {
					gate?: PermissionGate;
					askGate?: AskGate;
					confirm?: PermissionConfirm;
					modeRef?: PermissionModeRef;
				},
			) => EventBus;
			/** false 时所有项目自动信任（无人值守场景） */
			projectTrust?: boolean;
			/** 桌面端集成：追加系统提示词段落 + 额外技能目录（透传给 DefaultResourceLoader） */
			desktopIntegration?: {
				appendSystemPrompt: string[];
				additionalSkillPaths: string[];
				getAdditionalSkillPaths?: () => string[];
				additionalExtensionPaths?: string[];
				extensionPackageRoots?: string[];
				additionalPromptTemplatePaths?: string[];
				extensionFactoryForPath?: (
					path: string,
				) =>
					| Promise<import("../session-engine/sdk").ExtensionFactory | undefined>
					| import("../session-engine/sdk").ExtensionFactory
					| undefined;
			};
			/** Bundled pure Pi extensions (main sessions load all their entries). */
			bundledExtensions?: () => readonly BundledExtensionPackage[];
		},
	) {}

	/**
	 * 两阶段加载。askTrust=false 时信任未决按不信任处理（不弹窗）：draft 拉斜杠命令等
	 * 只读场景用，弹窗已在选目录时经 ensureTrust 前置。
	 */
	async load(
		cwd: string,
		options?: TrustLoadOptions,
	): Promise<{
		settingsManager: SettingsManager;
		resourceLoader: DefaultResourceLoader;
		eventBus?: EventBus;
	}> {
		const agentDir = getAgentDir();
		const settingsManager = useUtf8WindowsShell(
			SettingsManager.create(cwd, agentDir, { projectTrusted: false }),
		);
		const bundled = this.deps.bundledExtensions?.() ?? [];
		// Drone's own prompt sections go through appendSystemPromptOverride: passing appendSystemPrompt
		// would stop Pi from discovering the global / trusted-project APPEND_SYSTEM.md.
		const {
			appendSystemPrompt: desktopAppend = [],
			...desktop
		}: {
			appendSystemPrompt?: string[];
			additionalExtensionPaths?: string[];
			additionalSkillPaths?: string[];
		} = desktopLoaderOptions(this.deps.desktopIntegration, cwd, bundled);
		const extra = options?.loadHarness ? harnessPackage(bundled) : undefined;
		if (extra) {
			const existing = new Set(desktop.additionalExtensionPaths ?? []);
			const harnessPaths = bundledExtensionPaths([extra], "main").filter((p) => !existing.has(p));
			if (harnessPaths.length > 0) {
				desktop.additionalExtensionPaths = [...(desktop.additionalExtensionPaths ?? []), ...harnessPaths];
			}
		}
		const appSkillPaths = desktop.additionalSkillPaths ?? [];
		const eventBus = this.deps.createEventBus?.(cwd, {
			gate: options?.gate,
			askGate: options?.askGate,
			confirm: options?.confirm,
			modeRef: options?.modeRef,
		});
		const bundledWins = bundledWinsOptions(
			{ cwd, agentDir, settingsManager },
			{
				skillDirs: bundledSkillPaths(bundled),
				roots: [...bundled.map((pkg) => pkg.root), ...(extra ? [extra.root] : [])],
			},
			{
				...desktop,
				...(options?.extensionsOverride ? { extensionsOverride: options.extensionsOverride } : {}),
			},
		);
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			...(eventBus ? { eventBus } : {}),
			...desktop,
			...bundledWins,
			agentsFilesOverride: (base) => ({
				agentsFiles: filterProjectAgentsFiles(
					base.agentsFiles,
					cwd,
					agentDir,
					settingsManager.isProjectTrusted(),
				),
			}),
			skillsOverride: this.composeSkills(cwd, agentDir, bundledWins.skillsOverride, options?.skillsOverride),
			additionalSkillPaths: [...appSkillPaths, ...(options?.skillPaths ?? [])],
			// Order: SDK base, desktop notes, reply language, main bot role.
			appendSystemPromptOverride: (base: string[]) => [
				...base,
				...desktopAppend,
				...(options?.appendSystemPrompt ?? []),
			],
			// The permission re-check stays the last tool_call handler of the session.
			extensionFactories: placeFinalPermissionCheckLast([
				...this.deps.buildExtensions(cwd, options?.confirm, options?.modeRef),
				...(options?.extensionFactories ?? []),
			]),
		});
		await this.reloadWithTrust(cwd, settingsManager, resourceLoader, options?.askTrust);
		return { settingsManager, resourceLoader, ...(eventBus ? { eventBus } : {}) };
	}

	private composeSkills(
		cwd: string,
		agentDir: string,
		applyBundled: (result: LoadSkillsResult) => LoadSkillsResult,
		applyExtra: TrustLoadOptions["skillsOverride"],
	) {
		const getPaths = this.deps.desktopIntegration?.getAdditionalSkillPaths;
		return (result: LoadSkillsResult) => {
			const base = applyBundled(result);
			const skillPaths = getPaths?.().filter(Boolean) ?? [];
			if (!skillPaths.length) return applyExtra ? applyExtra(base) : base;
			const extra = loadSkills({ cwd, agentDir, skillPaths, includeDefaults: false });
			const seen = new Set(base.skills.map((skill) => skill.name));
			const merged = {
				skills: [...base.skills, ...extra.skills.filter((skill) => !seen.has(skill.name))],
				diagnostics: [...base.diagnostics, ...extra.diagnostics],
			};
			return applyExtra ? applyExtra(merged) : merged;
		};
	}
	/** 解析项目信任后重载资源（关闭信任检查时直接视为受信任） */
	private async reloadWithTrust(
		cwd: string,
		settingsManager: SettingsManager,
		resourceLoader: DefaultResourceLoader,
		askTrust: boolean | undefined,
	): Promise<void> {
		if (this.deps.projectTrust === false) {
			settingsManager.setProjectTrusted(true);
			await resourceLoader.reload();
			return;
		}
		await resourceLoader.reload({
			resolveProjectTrust: async () => {
				const trusted = await resolveProjectTrust({
					cwd,
					trustStore: this.deps.trustStore,
					defaultProjectTrust: settingsManager.getDefaultProjectTrust(),
					askUser:
						askTrust !== false && this.deps.canAsk() ? (dir, opts) => this.deps.ask(dir, opts) : undefined,
				});
				log.info("project trust resolved", cwd, { trusted });
				return trusted;
			},
		});
	}

	/**
	 * 项目信任前置决策（添加项目/切换 draft cwd 时由 renderer 调用）：未决则经
	 * TrustGate 弹窗，结果落 trust.json；此后 draft 拉命令与建会话都命中缓存，不再弹窗。
	 */
	async ensureTrust(cwd: string): Promise<boolean> {
		const settingsManager = SettingsManager.create(cwd, getAgentDir(), { projectTrusted: false });
		const trusted = await resolveProjectTrust({
			cwd,
			trustStore: this.deps.trustStore,
			defaultProjectTrust: settingsManager.getDefaultProjectTrust(),
			askUser: this.deps.canAsk() ? (dir, o) => this.deps.ask(dir, o) : undefined,
		});
		log.info("project trust ensured", cwd, { trusted });
		return trusted;
	}
}
