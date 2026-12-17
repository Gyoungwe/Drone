import type { SessionPackageVersion } from "./packages";

/** 已加载资源的作用域（用户级 ~/.pi/agent / 项目级 / 临时合成） */
export type ResourceScope = "user" | "project" | "temporary";

/** 技能领域分类来源（frontmatter 声明 / 托管 Jev / 本地 Laya / 规则层） */
export type SkillDomainSource = "frontmatter" | "jev" | "laya-local" | "rule";

/** 已加载的 skill（设置页 skills 面板数据源） */
export interface LoadedSkill {
	name: string;
	description: string;
	/** 来源作用域 */
	scope: ResourceScope;
	/** 来源标记（如用户级目录名 / 项目名） */
	source: string;
	/** SKILL.md 文件路径 */
	path: string;
	/** 可验证的上游仓库身份；没有锁定映射的本地技能不填写。 */
	repository?: string;
	/** 上游仓库的锁定提交（内置研究技能才有）。 */
	repositoryCommit?: string;
	/** 上游仓库内的相对 SKILL.md 路径。 */
	repositoryPath?: string;
	/** 是否禁用模型自动调用（仅手动触发） */
	disableModelInvocation: boolean;
	/** 归属科研能力域 ID（来自能力索引分类结果） */
	domain?: string;
	/** 归属科研能力域中文名称 */
	domainLabel?: string;
	/** 领域分类来源 */
	domainSource?: SkillDomainSource;
}

/** 已加载的扩展（设置页 extensions 面板数据源） */
export interface LoadedExtension {
	/** 显示名（路径 basename；内置 inline 扩展用合成名） */
	name: string;
	/** 扩展路径（inline 扩展为合成路径） */
	path: string;
	scope: ResourceScope;
	/** 来源标记 */
	source: string;
	/** 隐藏扩展（如部分内部扩展） */
	hidden: boolean;
	/** 注册的工具数 */
	toolsCount: number;
	/** 注册的工具名（用于识别 subagent 家族） */
	tools: string[];
	/** 注册的斜杠命令名 */
	commands: string[];
	/** 注册的 flag 数 */
	flagsCount: number;
	/** 注册的快捷键数 */
	shortcutsCount: number;
}

/**
 * Installed first-party Pi packages, as the host found them.  These are separate
 * from the session's loaded extension rows: a package can contribute an extension
 * without exposing its npm package identity through Pi's loader.
 */
export interface HostPluginPackage {
	name: string;
	version: string;
	host: "desktop" | "pi";
	status: "available" | "configure" | "unavailable";
	/** Runtime version currently serving this host capability, when it differs from package metadata. */
	currentVersion?: string | null;
	/** Version staged for the next safe session/worker boundary. */
	nextSessionVersion?: string | null;
	/** Last bounded worker/package lifecycle state. */
	lifecycleState?: "unconfigured" | "staged" | "verified" | "enabled" | "disabled" | "rolled_back";
	lastLifecycleError?: string;
	/** Package source and manifest projection used by the plugin source page. */
	source?: "drone" | "builtin" | "unknown";
	packageKind?: "pi" | "desktop-ui";
	description?: string;
	capabilities?: string[];
	piApiVersion?: number;
	pluginApi?: number;
	minHostVersion?: string;
	hosts?: string[];
	tools?: string[];
	permissions?: unknown;
	/** Whether permissions/tools/capabilities came from a Drone manifest. */
	manifestDeclared?: boolean;
}

export interface ResourceDiagnosticInfo {
	type: "warning" | "error" | "collision";
	message: string;
	path?: string;
}

export interface LoadedResources {
	skills: LoadedSkill[];
	skillDiagnostics: ResourceDiagnosticInfo[];
	extensions: LoadedExtension[];
	extensionErrors: { path: string; error: string }[];
	hostPlugins?: HostPluginPackage[];
	packageVersions?: SessionPackageVersion[];
	/**
	 * Pi 实际读进上下文的说明文件（AGENTS.override.md / AGENTS.md / CLAUDE.md 等），按加载顺序：
	 * 全局 agent 目录的在前，再从文件系统根往下到工作目录的各级。
	 */
	contextFiles?: { path: string }[];
	/** Session working directory and its trust state when the resources were loaded. */
	cwd?: string;
	projectTrusted?: boolean;
	/** SYSTEM.md that replaced the system prompt, if any. */
	systemPromptSource?: string;
	/** APPEND_SYSTEM.md files Pi appended (global or trusted project). */
	appendSystemPromptSources?: string[];
}
