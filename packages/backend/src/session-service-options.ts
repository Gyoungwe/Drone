import type { DroneRuntime, HarnessUnit } from "@drone/shared";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PermissionSettingsService } from "./services/permissions";

export interface SessionServiceOptions {
	onDirectJob?: (gate: import("./permissions/gate").PermissionGate, event: unknown) => void;
	/** 已登记的远程主机目录（由组合根接到计算主机登记表），供 ssh / ssh_hosts 工具使用 */
	listSshHosts?: (cwd?: string) => Promise<import("./compute/ssh-host-config").SshHostEntry[]>;
	/** 宿主原生 SSH SFTP/SCP 文件直传桥接（复用 DefaultComputeExecutor 传输层，零 Base64）。 */
	sshTransfer?: {
		resolveHost: (aliasOrHost: string) => Promise<import("@drone/compute").HostProfile | undefined>;
		executor: import("./compute/ssh-transfer-bridge").SshTransferExecutor;
		onTransferSucceeded?: (info: {
			host: string;
			remotePath: string;
			cwd?: string;
			sessionId?: string;
		}) => void;
	};
	/** 观察记忆库；缺省不捕获、不注入。 */
	/** 默认工作目录（createSession 未指定时使用） */
	defaultCwd?: string;
	/** 每会话工具白名单；缺省用 pi 默认（read/bash/edit/write） */
	tools?: string[];
	/** 额外自定义工具 */
	customTools?: ToolDefinition[];
	/** 重开会话发现最近被中断的 safe 工具时，自动发起只读恢复重跑（默认 true）。 */
	autoResumeInterrupted?: boolean;
	/** 是否启用权限确认门控（false 时 confirm 直接通过） */
	permissionGates?: boolean;
	/** 是否注册内置权限门控扩展（false 时逐工具规则不生效；用户换用自己的权限扩展时关闭）。permissionGates=false 时强制不注册 */
	permissionExtension?: boolean;
	/** 是否注册模型上下文合同与 compact checkpoint 扩展（默认 true）。 */
	harnessContext?: boolean;
	/** 独立 harness 单元开关；缺省全部启用，harnessContext=false 仍优先关闭全部。 */
	harness?: Partial<Record<HarnessUnit, boolean>>;
	/** 是否启用项目信任门控（false 时所有项目自动信任，项目资源直接加载；供无人值守场景用） */
	projectTrust?: boolean;
	/** 桌面端 userData 根目录，用于诊断存储清单；不读取其中的文件内容。 */
	userDataDir?: string;
	/** Host-owned runtime container; omitted only for direct compatibility construction. */
	runtime?: DroneRuntime;
	/** Optional project research-state root registered for the inquiry adapter. */
	inquiryDir?: string;
	/** Host-wide root for per-project inquiry ledgers. */
	projectsDir?: string;
	/** Existing v0.19.0 single ledger, mounted read-only for preservation. */
	legacyInquiryDir?: string;
	/** Host-owned permission settings service; omitted for direct compatibility construction. */
	permissions?: PermissionSettingsService;
	/** Read-only built-in packages the composition root ships; package changes to them are refused. */
	isBuiltinPackage?: (name: string) => boolean;
	/**
	 * 随包自带的 bot 定义（bot 模式）：目录 + 主进程代码里编入的摘要清单；只有清单相符的文件算自带。
	 */
	bundledBots?: import("./bots/catalog").BundledBots;
	/** 密钥保护器（桌面端注入本机 0600 文件保护器）：宿主签名密钥与凭据库用它存盘；不传 = 不可用。 */
	hostKeyProtector?: import("./storage/host-signing-key").KeyProtector;
	/** Custom fetch implementation injected by the host (e.g. Electron net.fetch for system proxy). */
	fetchImpl?: typeof fetch;
	/**
	 * 桌面端集成（Electron 专用；纯 CLI 环境不传）：
	 * appendSystemPrompt = 追加进每次会话系统提示词的段落；
	 * additionalSkillPaths = 额外技能目录（描述原生进可用技能清单）。
	 */
	desktopIntegration?: {
		appendSystemPrompt: string[];
		additionalSkillPaths: string[];
		/** Dynamic skill directories resolved on every resource load/reload (e.g. custom user skill repos). */
		getAdditionalSkillPaths?: () => string[];
		additionalExtensionPaths?: string[];
		/** `node_modules` roots holding the bundled pure Pi extensions (first root that has them wins). */
		extensionPackageRoots?: string[];
		additionalPromptTemplatePaths?: string[];
		extensionFactoryForPath?: (
			path: string,
		) =>
			| Promise<import("./session-engine/sdk").ExtensionFactory | undefined>
			| import("./session-engine/sdk").ExtensionFactory
			| undefined;
	};
}
