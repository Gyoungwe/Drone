import { resolve } from "node:path";
import type {
	HostPluginPackage,
	LoadedResources,
	LoadedSkill,
	ResourceDiagnosticInfo,
	SlashCommandInfo,
} from "@drone/shared";
import { redactSecrets } from "@gyoungwe/drone-contracts";
import type { McpReloadReceipt } from "@gyoungwe/drone-contracts/nsh-protocol";

export type { McpReloadReceipt };

import type { ProjectResourceLoader } from "../project/trust-loader";
import type { RegisteredSession, SessionRegistry } from "../session/registry";
import { type AgentSession, getAgentDir, type SessionEngine } from "../session-engine/engine";
import type { EventBus } from "../session-engine/sdk";
import type { SessionServiceOptions } from "../session-service";
import {
	presentExtensionCommands,
	type SlashSkillResolver,
	slashCommandsForLoader,
	slashCommandsForSession,
} from "../slash-commands";
import { deriveHostPluginPackages } from "./host-plugin-packages";
import {
	managedAgentPackageRoot,
	moduleNodeModulesRoots,
	packagedResourceRoots,
	scanInstalledPackages,
} from "./installed-package-scan";
import type { SessionPackageVersions } from "./session-package-versions";
import { SlashCommandCwdCache } from "./session-resource-cache";
import { createSkillDomainResolver } from "./skill-domain-resolver";
import { createSkillRepositoryResolver } from "./skill-repository-url";

export interface SessionResourceHost {
	readonly options: SessionServiceOptions;
	readonly registry: SessionRegistry;
	readonly sessionEngine: SessionEngine;
	readonly projectLoader: ProjectResourceLoader;
	readonly activeEventBuses?: Set<EventBus>;
	readonly packageVersions?: SessionPackageVersions;
	requireSession(id: string): RegisteredSession;
	log: {
		info: (message: string, ...args: unknown[]) => void;
		warn: (message: string, ...args: unknown[]) => void;
	};
}

export class SessionResourceService {
	private configGeneration = 0;
	private readonly pendingReloads = new Map<string, number>();
	private readonly loadedGenerations = new Map<string, number>();
	private readonly activeReloads = new Map<string, { generation: number; promise: Promise<boolean> }>();
	private readonly lastReloadErrors = new Map<string, string>();
	private readonly slashCommandCache = new SlashCommandCwdCache();

	constructor(private readonly host: SessionResourceHost) {}

	invalidateSlashCommandCache(cwd?: string): void {
		this.slashCommandCache.invalidate(cwd);
	}

	hasPendingReload(sessionId: string): boolean {
		return this.pendingReloads.has(sessionId);
	}

	getLastReloadError(sessionId: string): string | undefined {
		return this.lastReloadErrors.get(sessionId);
	}

	forgetSession(sessionId: string): void {
		this.pendingReloads.delete(sessionId);
		this.loadedGenerations.delete(sessionId);
		this.lastReloadErrors.delete(sessionId);
	}

	private createSkillMapper(cwd?: string): SlashSkillResolver {
		const resolveRepo = createSkillRepositoryResolver();
		const resolveDomain = createSkillDomainResolver(cwd);
		return (skill): LoadedSkill => {
			const upstream = resolveRepo({
				name: skill.name,
				filePath: skill.filePath,
				source: skill.sourceInfo.source,
			});
			const domain = resolveDomain({ name: skill.name, filePath: skill.filePath });
			return {
				name: skill.name,
				description: skill.description,
				scope: skill.sourceInfo.scope,
				source: skill.sourceInfo.source,
				path: skill.filePath,
				...(upstream
					? {
							repository: upstream.repository,
							...(upstream.path ? { repositoryPath: upstream.path } : {}),
						}
					: {}),
				...(domain ? domain : {}),
				disableModelInvocation: skill.disableModelInvocation,
			};
		};
	}

	/**
	 * Plugin-page rows for the first-party packages that are actually installed.
	 *
	 * Pi's resource loader exposes the extension path, but not the package that
	 * owns it. The host therefore scans the install roots, describes each package
	 * from its own manifest and pairs worker lifecycles with the package that
	 * owns the worker path; it ships no package inventory of its own.
	 */
	private hostPluginPackages(): HostPluginPackage[] {
		const installed = scanInstalledPackages(this.packageInstallRoots());
		return deriveHostPluginPackages(installed);
	}

	/**
	 * Where installed packages live.
	 *
	 * The host's own copies come first — a read-only built-in must not be
	 * shadowed by a user's copy — then the host's own modules, and last the
	 * managed Pi install root a user's packages land in. Nothing here names a
	 * package.
	 */
	private packageInstallRoots(): string[] {
		return [
			...packagedResourceRoots(),
			...moduleNodeModulesRoots(import.meta.url),
			managedAgentPackageRoot(),
		];
	}

	/** 列出斜杠命令：内置（标记 supported）+ prompt 模板 + skill + 扩展命令 */
	async listSlashCommands(sessionId: string): Promise<SlashCommandInfo[]> {
		const entry = this.host.requireSession(sessionId);
		return slashCommandsForSession(entry.session, this.createSkillMapper(entry.cwd));
	}

	/**
	 * 无会话列出斜杠命令（draft 新会话的补全数据源）：三类命令都只依赖
	 * DefaultResourceLoader（扩展命令在加载期注册进 ext.commands），无需建会话。
	 * 信任未决的项目不弹窗、按不信任只加载用户级资源（弹窗已在选目录时前置）。
	 */
	async listSlashCommandsForCwd(cwd?: string): Promise<SlashCommandInfo[]> {
		const target = cwd || this.host.options.defaultCwd || process.cwd();
		return this.slashCommandCache.getOrLoad(getAgentDir(), target, async () => {
			const { resourceLoader, eventBus } = await this.host.projectLoader.load(target, {
				askTrust: false,
			});
			try {
				return slashCommandsForLoader(resourceLoader, this.createSkillMapper(target));
			} finally {
				if (eventBus) this.host.activeEventBuses?.delete(eventBus);
			}
		});
	}

	/** 项目信任前置决策（添加项目/切换 draft cwd 时由 renderer 调用） */
	async ensureProjectTrust(cwd: string): Promise<boolean> {
		const trusted = await this.host.projectLoader.ensureTrust(cwd);
		this.slashCommandCache.invalidate();
		return trusted;
	}

	/** 扩展显示名：`<inline:N>` 原样，目录式扩展取最后一段（剥 index.ts 后缀） */
	private extensionDisplayName(path: string): string {
		const cleaned = path.replace(/\/index\.(ts|js)$/, "");
		const base = cleaned.split("/").findLast(Boolean);
		return base ?? path;
	}

	private toolCollisions(
		extensions: ReturnType<AgentSession["resourceLoader"]["getExtensions"]>["extensions"],
	): ResourceDiagnosticInfo[] {
		const firstToolOwner = new Map<string, { path: string; source: string }>();
		const toolCollisions: ResourceDiagnosticInfo[] = [];
		for (const extension of extensions) {
			for (const toolName of extension.tools.keys()) {
				const owner = firstToolOwner.get(toolName);
				if (!owner) {
					firstToolOwner.set(toolName, { path: extension.path, source: extension.sourceInfo.source });
					continue;
				}
				if (owner.path === extension.path) continue;
				toolCollisions.push({
					type: "collision",
					message: `Tool "${toolName}" is declared by ${owner.source} and ${extension.sourceInfo.source}; keeping the first registration.`,
					path: extension.path,
				});
			}
		}
		return toolCollisions;
	}

	private describeExtension(
		ext: ReturnType<AgentSession["resourceLoader"]["getExtensions"]>["extensions"][number],
	): LoadedResources["extensions"][number] {
		return {
			name: this.extensionDisplayName(ext.path),
			path: ext.path,
			scope: ext.sourceInfo.scope,
			source: ext.sourceInfo.source,
			hidden: ext.hidden === true,
			toolsCount: ext.tools.size,
			tools: [...ext.tools.keys()],
			commands: presentExtensionCommands(
				[...ext.commands.values()].map((command) => ({ ...command, invocationName: command.name })),
			).map((command) => command.name),
			flagsCount: ext.flags.size,
			shortcutsCount: ext.shortcuts.size,
		};
	}

	/**
	 * 活跃会话正处于流式/压缩态时会被 reloadMcpSessions 跳过，避免打断运行中的 session；
	 * 此时技能页读取资源安全地从只读临时 loader 刷磁盘最新技能清单，不干扰原会话。
	 */
	private async readLiveSkillsForBusySession(
		cwd: string,
		fallback: ReturnType<AgentSession["resourceLoader"]["getSkills"]>,
	) {
		try {
			const { resourceLoader, eventBus } = await this.host.projectLoader.load(cwd, { askTrust: false });
			try {
				return resourceLoader.getSkills();
			} finally {
				if (eventBus) this.host.activeEventBuses?.delete(eventBus);
			}
		} catch (err) {
			this.host.log.warn("busy session live skill scan failed, falling back to snapshot", cwd, err);
			return fallback;
		}
	}

	/** 读取会话已加载的资源（skills/扩展；设置页展示用） */
	async getLoadedResources(sessionId: string): Promise<LoadedResources> {
		const entry = this.host.requireSession(sessionId);
		const packageVersions = this.host.packageVersions?.forSession(entry);
		const session = entry.session;
		const snapshotSkills = session.resourceLoader.getSkills();
		const skillResult =
			session.isStreaming || session.isCompacting
				? await this.readLiveSkillsForBusySession(entry.cwd, snapshotSkills)
				: snapshotSkills;
		const extResult = session.resourceLoader.getExtensions();
		const mapSkill = this.createSkillMapper(entry.cwd);
		return {
			skills: skillResult.skills.map(mapSkill),
			skillDiagnostics: [
				...skillResult.diagnostics.map((d) => ({
					type: d.type,
					message: d.message,
					path: d.path,
				})),
				...this.toolCollisions(extResult.extensions),
			],
			extensions: extResult.extensions.map((ext) => this.describeExtension(ext)),
			extensionErrors: extResult.errors,
			hostPlugins: this.hostPluginPackages(),
			contextFiles: session.resourceLoader.getAgentsFiles().agentsFiles.map((file) => ({ path: file.path })),
			cwd: entry.cwd,
			projectTrusted: session.settingsManager.isProjectTrusted(),
			...this.promptSources(session),
			...(packageVersions?.length ? { packageVersions } : {}),
		};
	}

	private promptSources(
		session: AgentSession,
	): Pick<LoadedResources, "systemPromptSource" | "appendSystemPromptSources"> {
		const system = session.resourceLoader.getSystemPromptSource()?.path;
		return {
			...(system ? { systemPromptSource: system } : {}),
			appendSystemPromptSources: session.resourceLoader.getAppendSystemPromptSources().map((s) => s.path),
		};
	}

	private runSessionReload(
		entry: RegisteredSession,
		generation: number,
		logPrefix: string,
	): Promise<boolean> {
		const { sessionId } = entry.session;
		const inflight = this.activeReloads.get(sessionId);
		if (inflight) {
			if (generation > inflight.generation) {
				this.pendingReloads.set(sessionId, Math.max(this.pendingReloads.get(sessionId) ?? 0, generation));
			}
			return inflight.promise;
		}
		const promise = (async (): Promise<boolean> => {
			try {
				await this.host.sessionEngine.reload(entry.session);
				this.loadedGenerations.set(
					sessionId,
					Math.max(this.loadedGenerations.get(sessionId) ?? 0, generation),
				);
				this.lastReloadErrors.delete(sessionId);
				return true;
			} catch (err) {
				const raw = err instanceof Error ? err.message : String(err);
				this.lastReloadErrors.set(
					sessionId,
					redactSecrets(raw, undefined, "[redacted]", { highEntropy: false }).slice(0, 240),
				);
				this.host.log.warn(logPrefix, sessionId, err);
				return false;
			} finally {
				this.activeReloads.delete(sessionId);
			}
		})();
		this.activeReloads.set(sessionId, { generation, promise });
		return promise.then((ok) => {
			const queued = this.pendingReloads.get(sessionId);
			if (
				ok &&
				queued !== undefined &&
				queued > generation &&
				!entry.session.isStreaming &&
				!entry.session.isCompacting &&
				this.host.registry.get(sessionId) === entry
			) {
				return this.flushPendingReload(sessionId);
			}
			return ok;
		});
	}

	/**
	 * 若会话在流式/压缩期间跳过了热重载，在其空闲后补执行一次 sessionEngine.reload。
	 * 自带按 (sessionId, configGeneration) 的防重入与同代次去重；若会话已关闭则顺手清理集合。
	 */
	async flushPendingReload(sessionId: string): Promise<boolean> {
		const inflight = this.activeReloads.get(sessionId);
		if (inflight) return inflight.promise;
		const targetGeneration = this.pendingReloads.get(sessionId);
		if (targetGeneration === undefined) return false;
		const entry = this.host.registry.get(sessionId);
		if (!entry) {
			this.forgetSession(sessionId);
			return false;
		}
		if (entry.session.isStreaming || entry.session.isCompacting) return false;
		this.pendingReloads.delete(sessionId);
		if ((this.loadedGenerations.get(sessionId) ?? 0) >= targetGeneration) return false;
		return this.runSessionReload(entry, targetGeneration, "deferred MCP session reload failed");
	}

	/**
	 * MCP 配置变更后热重载空闲会话，对齐 CLI /reload。传 cwd 只重载该项目的会话；
	 * 不传表示改的是用户级配置（影响所有项目），重载全部会话。
	 * 同一 (sessionId, configGeneration) 合并去重，忙碌会话记入 pendingReloads。
	 */
	async reloadMcpSessions(cwd?: string, configGeneration?: number): Promise<McpReloadReceipt> {
		this.slashCommandCache.invalidate(cwd);
		const explicitGen =
			typeof configGeneration === "number" && Number.isSafeInteger(configGeneration) && configGeneration > 0;
		this.configGeneration = explicitGen
			? Math.max(this.configGeneration, configGeneration)
			: this.configGeneration + 1;
		const generation = this.configGeneration;
		const target = cwd ? resolve(cwd) : undefined;
		let reloaded = 0;
		let deferred = 0;
		let matchedSessions = 0;
		const failed: Array<{ sessionId: string; error: string }> = [];
		for (const entry of this.host.registry.list()) {
			if (target && resolve(entry.cwd) !== target) continue;
			matchedSessions += 1;
			const { sessionId } = entry.session;
			if ((this.loadedGenerations.get(sessionId) ?? 0) >= generation) continue;
			if (entry.session.isStreaming || entry.session.isCompacting) {
				this.pendingReloads.set(sessionId, Math.max(this.pendingReloads.get(sessionId) ?? 0, generation));
				deferred += 1;
				this.host.log.info("defer MCP reload while session busy", sessionId, {
					cwd: entry.cwd,
					generation,
				});
				continue;
			}
			const pendingGen = this.pendingReloads.get(sessionId);
			if (pendingGen !== undefined && pendingGen <= generation) this.pendingReloads.delete(sessionId);
			const ok = await this.runSessionReload(entry, generation, "MCP session reload failed");
			if (ok) reloaded += 1;
			else
				failed.push({
					sessionId,
					error: this.lastReloadErrors.get(sessionId) ?? "MCP session reload failed",
				});
		}
		return { reloaded, deferred, failed, matchedSessions };
	}
}
