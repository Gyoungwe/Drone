import { dirname, resolve, sep } from "node:path";
import type { BotMemoryAccess } from "@drone/shared";
import { createLogger } from "../log";
import {
	type PermissionConfirm,
	type PermissionModeRef,
	placeFinalPermissionCheckLast,
} from "../permissions/extension";
import { createProcessSandboxedExtension, type PluginSandboxPolicy } from "../plugin-sandbox";
import type { PluginNativeBootstrap, PluginNativeIntegration } from "../plugins/coordinator";
import { replyLanguagePrompt } from "../reply-language";
import type { SessionPackageSources } from "../services/session-package-sources";
import { mainPackageOptions } from "../session-engine/package-allowlist";
import { sandboxExtensionFactory } from "../session-engine/sandbox-loader";
import type {
	HostExtensionSelectionReceipt,
	InlineExtension,
	ProjectTrustStore,
} from "../session-engine/sdk";
import { DefaultResourceLoader, getAgentDir, loadSkills, SettingsManager } from "../session-engine/sdk";
import { memoryIndexPrompt } from "./project-memory";
import { resolveProjectTrust, type TrustOptionInternal } from "./trust";

const log = createLogger("backend");

/** 内置扩展注册编排（cwd + 会话的 confirm 通道 + 权限模式引用拼装 todo-reminder/权限门控/视觉代理；开关逻辑在调用方） */
export type ExtensionFactoryBuilder = (
	cwd: string,
	confirm: PermissionConfirm | undefined,
	modeRef?: PermissionModeRef,
) => InlineExtension[];

/**
 * 项目资源加载器（对齐 CLI main.js:533-570 的两阶段加载）：
 * 先 projectTrusted=false 只加载用户级资源 → 解析项目信任 → 按结果重载。
 * 不信任时项目级 settings/extensions/skills/prompts/themes 不加载。
 */
type DesktopIntegration = NonNullable<
	ConstructorParameters<typeof ProjectResourceLoader>[0]["desktopIntegration"]
>;
type LoadedExtensions = ReturnType<DefaultResourceLoader["getExtensions"]>;
type SkillsOverride = NonNullable<ConstructorParameters<typeof DefaultResourceLoader>[0]["skillsOverride"]>;

/**
 * The session's own skill files (the main bot's verified playbooks) keep their names: a user or
 * project skill with the same name is dropped instead of replacing them (the SDK keeps the first).
 */
function ownSkillsWin(cwd: string, agentDir: string, own: readonly string[]): SkillsOverride {
	return (base) => {
		const mine = loadSkills({ cwd, agentDir, skillPaths: [...own], includeDefaults: false }).skills;
		const names = new Set(mine.map((skill) => skill.name));
		const shadowed = base.skills.filter((skill) => names.has(skill.name) && !own.includes(skill.filePath));
		if (shadowed.length)
			log.warn("same-name skills ignored for the main bot playbooks", {
				paths: shadowed.map((s) => s.filePath),
			});
		return {
			skills: [...base.skills.filter((skill) => !names.has(skill.name)), ...mine],
			diagnostics: base.diagnostics.filter((d) => !(d.collision && names.has(d.collision.name))),
		};
	};
}

/** ProjectResourceLoader.load 的会话选项（主 bot 的角色、工作方案、记忆与技能白名单等）。 */
type TrustLoadOptions = {
	askTrust?: boolean;
	nativeBootstrap?: PluginNativeBootstrap;
	confirm?: PermissionConfirm;
	modeRef?: PermissionModeRef;
	extensionFactories?: InlineExtension[];
	packageSources?: SessionPackageSources;
	/** Appended after every other system prompt section (main bot role). */
	appendSystemPrompt?: readonly string[];
	/** Extra skill files for this session only (the main bot's verified playbooks). */
	skillPaths?: readonly string[];
	/** Main bot memory access: a layer set to off gets no memory index in the system prompt. */
	memoryAccess?: BotMemoryAccess;
	/** Main bot skill allowlist: only these skills load (its own playbooks always stay). */
	skills?: readonly string[];
	/** Main bot third-party Pi package allowlist (first-party and host extensions always load). */
	extensions?: readonly string[];
};

/** 技能文件在宿主追加的技能路径（文件或目录，如 drone-ui-plugin）里。 */
const underAppPath = (filePath: string, appPaths: readonly string[]) =>
	appPaths.some((path) => {
		const root = resolve(path);
		const file = resolve(filePath);
		return file === root || file.startsWith(`${root}${sep}`);
	});

/**
 * 主会话的技能覆盖：主 bot 写了 `skills:` 时只留白名单里的技能，宿主追加的技能（appPaths）照旧都在；
 * 再让主 bot 的工作方案（own）保住名字。两者都没有时不覆盖（全部技能，与原来相同）。
 */
export function sessionSkills(
	cwd: string,
	agentDir: string,
	scope: { own: readonly string[]; allow?: readonly string[]; appPaths: readonly string[] },
): SkillsOverride | undefined {
	const { own, allow, appPaths } = scope;
	if (!own.length && !allow) return undefined;
	const keepOwn: SkillsOverride = own.length ? ownSkillsWin(cwd, agentDir, own) : (base) => base;
	if (!allow) return keepOwn;
	const listed = new Set(allow);
	return (base) =>
		keepOwn({
			...base,
			skills: base.skills.filter((skill) => listed.has(skill.name) || underAppPath(skill.filePath, appPaths)),
		});
}

const MCP_RUNTIME_SEGMENT = /[\\/]pi-mcp-adapter[\\/]/;

/**
 * Keep exactly one MCP runtime: the host-bundled pi-mcp-adapter wins over copies a user or
 * project installed through pi packages (`npm:pi-mcp-adapter`), which would otherwise register
 * the same `mcp` tool and `/mcp` command twice.
 */
export function preferBundledMcpRuntime(bundledPath: string) {
	const bundledDir = dirname(resolve(bundledPath));
	return (base: LoadedExtensions): LoadedExtensions => {
		const extensions = base.extensions.filter((extension) => {
			if (extension.path.startsWith("<inline:")) return true;
			const path = resolve(extension.path);
			if (!MCP_RUNTIME_SEGMENT.test(path)) return true;
			const keep = path.startsWith(bundledDir);
			if (!keep) log.info("ignored duplicate MCP runtime; using the bundled one", path);
			return keep;
		});
		return extensions.length === base.extensions.length ? base : { ...base, extensions };
	};
}

export function desktopLoaderOptions(
	integration: DesktopIntegration | undefined,
	cwd?: string,
	nativeBootstrap?: PluginNativeBootstrap,
	packageSources?: SessionPackageSources,
	projectMemoryIndex = true,
) {
	if (!integration) return {};
	const delivery = nativeBootstrap?.delivery;
	const { mcpRuntimePath, sandboxedExtensions, pluginRuntimeDirectory, nativeRuntime, ...rest } = integration;
	const sandbox =
		pluginRuntimeDirectory && cwd
			? sandboxExtensionFactory(
					pluginRuntimeDirectory,
					[...(rest.additionalExtensionPaths ?? []), ...(mcpRuntimePath ? [mcpRuntimePath] : [])],
					cwd,
				)
			: undefined;
	// The UI language can change between sessions; read it on every (re)load.
	// P12: project memory index (.pi/memory/MEMORY.md) only — bodies are read on demand.
	const options = {
		...rest,
		...(delivery
			? {
					hostExtensionSelection: (receipt: HostExtensionSelectionReceipt) => {
						if (receipt.phase === "loading") delivery.invalidateSelection();
						else delivery.confirmSelection(receipt.paths);
					},
				}
			: {}),
		...(pluginRuntimeDirectory && cwd
			? {
					// Built-in package entries load only where the managed factory below owns them.
					...(nativeRuntime?.extensionPaths?.().length
						? {
								additionalExtensionPaths: [
									...(rest.additionalExtensionPaths ?? []),
									...nativeRuntime.extensionPaths(),
								],
							}
						: {}),
					extensionFactoryForPath: async (path: string) => {
						const selected = nativeBootstrap?.delivery?.observeSelectedPath(path);
						if (selected?.kind === "unconfirmed")
							throw new Error("Native extension source authority is unavailable");
						if (selected?.kind === "managed" && selected.state !== "enabled")
							throw new Error("Native extension source is not enabled");
						if (nativeRuntime?.manages(path))
							return nativeBootstrap ? nativeBootstrap.factoryForPath(path) : () => {};
						return sandbox?.(packageSources?.retainPath(path) ?? path);
					},
				}
			: {}),
		...(sandboxedExtensions?.length
			? {
					extensionFactories: sandboxedExtensions.map((policy) => createProcessSandboxedExtension(policy)),
				}
			: {}),
		appendSystemPrompt: [
			...rest.appendSystemPrompt,
			...replyLanguagePrompt(),
			...(cwd && projectMemoryIndex ? memoryIndexPrompt(cwd) : []),
		],
	};
	if (!mcpRuntimePath) return options;
	return {
		...options,
		additionalExtensionPaths: [...(options.additionalExtensionPaths ?? []), mcpRuntimePath],
		extensionsOverride: preferBundledMcpRuntime(mcpRuntimePath),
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
			/** false 时所有项目自动信任（无人值守场景） */
			projectTrust?: boolean;
			/** 桌面端集成：追加系统提示词段落 + 额外技能目录（透传给 DefaultResourceLoader） */
			desktopIntegration?: {
				appendSystemPrompt: string[];
				additionalSkillPaths: string[];
				additionalExtensionPaths?: string[];
				/** Optional third-party extensions loaded through the process sandbox proxy. */
				sandboxedExtensions?: PluginSandboxPolicy[];
				pluginRuntimeDirectory?: string;
				nativeRuntime?: PluginNativeIntegration;
				additionalPromptTemplatePaths?: string[];
				academicPiRoot?: string;
				mcpRuntimePath?: string;
			};
			/** 主 bot 的全局记忆索引（T661）：只在受信任时叠在项目记忆索引之后，与它分开标注。 */
			globalMemoryIndex?: () => string[];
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
	}> {
		const agentDir = getAgentDir();
		const settingsManager = useUtf8WindowsShell(
			SettingsManager.create(cwd, agentDir, { projectTrusted: false }),
		);
		const packageSources = options?.packageSources;
		const desktop = desktopLoaderOptions(
			this.deps.desktopIntegration,
			cwd,
			options?.nativeBootstrap,
			packageSources,
			options?.memoryAccess?.project !== "off",
		);
		const skillsOverride = sessionSkills(cwd, agentDir, {
			own: options?.skillPaths ?? [],
			...(options?.skills ? { allow: options.skills } : {}),
			appPaths: (desktop as { additionalSkillPaths?: string[] }).additionalSkillPaths ?? [],
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			...desktop,
			...mainPackageOptions({ cwd, agentDir, settingsManager }, desktop, packageSources, options?.extensions),
			...(options?.skillPaths?.length
				? {
						additionalSkillPaths: [
							...((desktop as { additionalSkillPaths?: string[] }).additionalSkillPaths ?? []),
							...options.skillPaths,
						],
					}
				: {}),
			...(skillsOverride ? { skillsOverride } : {}),
			// Order: SDK base, desktop notes, reply language, project memory index, global memory index
			// (trusted only), main bot role. Evaluated after trust resolves; identical bytes while unchanged.
			appendSystemPromptOverride: (base: string[]) => [
				...base,
				...(settingsManager.isProjectTrusted() && options?.memoryAccess?.global !== "off"
					? (this.deps.globalMemoryIndex?.() ?? [])
					: []),
				...(options?.appendSystemPrompt ?? []),
			],
			// Sandboxed proxies join the built-in list instead of replacing it, and the
			// permission re-check stays the last tool_call handler of the session.
			extensionFactories: placeFinalPermissionCheckLast([
				...this.deps.buildExtensions(cwd, options?.confirm, options?.modeRef),
				...(options?.extensionFactories ?? []),
				...((desktop as { extensionFactories?: InlineExtension[] }).extensionFactories ?? []),
			]),
		});
		await this.reloadWithTrust(cwd, settingsManager, resourceLoader, options?.askTrust);
		this.assertAcademicOwner(resourceLoader);
		return { settingsManager, resourceLoader };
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

	private assertAcademicOwner(loader: DefaultResourceLoader): void {
		if (!this.deps.desktopIntegration?.academicPiRoot) return;
		const duplicate = loader
			.getExtensions()
			.extensions.find((e) => !e.path.startsWith("<inline:") && e.commands.has("ars-pi-start"));
		if (duplicate)
			throw new Error(
				`ARS is already registered by ${duplicate.path}. Do not run the standalone wrapper alongside the Drone ARS bridge; remove one installation explicitly.`,
			);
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
