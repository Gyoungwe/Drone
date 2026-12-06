import {
	AppContract,
	BackgroundJobsContract,
	BotsContract,
	ComputeContract,
	channelOf,
	DecisionModelContract,
	DispatchContract,
	ExtensionCredentialsContract,
	HandoffsContract,
	InstitutionalContract,
	ItemsContract,
	KnowledgeReadContract,
	McpContract,
	MemoryContract,
	type MobileAccessMode,
	MobileLinkContract,
	PackagesContract,
	PermissionsContract,
	ProjectSpaceContract,
	ResourceBriefsContract,
	SessionsContract,
	SettingsContract,
	SubagentsContract,
	type UiError,
} from "@drone/shared";

export type MobilePolicyErrorCode = "mobile_desktop_only" | "mobile_readonly_blocked";

export class MobileGatewayPolicyError extends Error {
	readonly code: MobilePolicyErrorCode;
	readonly channel: string;
	readonly uiError: UiError;

	constructor(code: MobilePolicyErrorCode, channel: string, detail: string) {
		super(detail);
		this.name = "MobileGatewayPolicyError";
		this.code = code;
		this.channel = channel;
		this.uiError = {
			code,
			severity: "warning",
			source: "app",
			titleKey:
				code === "mobile_readonly_blocked" ? "error.title.mobileReadonly" : "error.title.mobileDesktopOnly",
			detail,
			actions: ["copyDetail"],
			timestamp: Date.now(),
		};
	}
}

/**
 * 6 大类桌面独占操作：任何移动端连接（含 collaborate）一律服务端硬拦截。
 */
const DESKTOP_ONLY_CHANNELS = new Set<string>([
	// 1. API / OAuth 凭据与提供商写配置
	channelOf(SettingsContract, "saveApiKey"),
	channelOf(SettingsContract, "removeCredential"),
	channelOf(SettingsContract, "addCustomProvider"),
	channelOf(SettingsContract, "updateCustomProvider"),
	channelOf(SettingsContract, "removeCustomProvider"),
	channelOf(SettingsContract, "setProviderBaseUrl"),
	channelOf(SettingsContract, "setProviderModelOverride"),
	channelOf(SettingsContract, "syncProviderModels"),
	channelOf(SettingsContract, "testProvider"),
	channelOf(SettingsContract, "setModelHidden"),
	channelOf(SettingsContract, "setModelsHidden"),
	channelOf(SettingsContract, "setSubagentModel"),
	channelOf(SettingsContract, "setSubagentThinking"),
	channelOf(SettingsContract, "setBackgroundReviewerModel"),
	channelOf(SettingsContract, "setSummaryModel"),
	channelOf(SettingsContract, "setSearchModel"),
	channelOf(SettingsContract, "setTranslationModel"),
	channelOf(SettingsContract, "startProviderLogin"),
	channelOf(SettingsContract, "cancelProviderLogin"),
	channelOf(SettingsContract, "respondProviderLogin"),
	channelOf(SettingsContract, "updateAntigravityRuntime"),
	channelOf(ExtensionCredentialsContract, "saveZotero"),
	channelOf(ExtensionCredentialsContract, "saveWebdav"),
	channelOf(ExtensionCredentialsContract, "clearWebdav"),
	channelOf(InstitutionalContract, "saveConfig"),
	channelOf(InstitutionalContract, "openLogin"),
	channelOf(InstitutionalContract, "openUrl"),
	channelOf(InstitutionalContract, "clear"),
	channelOf(InstitutionalContract, "testAccess"),
	channelOf(DecisionModelContract, "saveDecisionModelSettings"),
	channelOf(DecisionModelContract, "setDecisionModelApiKey"),
	channelOf(DecisionModelContract, "clearDecisionModelApiKey"),
	channelOf(DecisionModelContract, "testDecisionModelConnection"),
	// 2. 扩展与 MCP 安装/变更
	channelOf(PackagesContract, "installPackage"),
	channelOf(PackagesContract, "updatePackage"),
	channelOf(PackagesContract, "rollbackPackage"),
	channelOf(PackagesContract, "removePackage"),
	channelOf(PackagesContract, "installPluginSource"),
	channelOf(PackagesContract, "updateInstalledSkill"),
	channelOf(McpContract, "setServerEnabled"),
	channelOf(McpContract, "openConfig"),
	channelOf(McpContract, "addPreset"),
	channelOf(McpContract, "previewManifest"),
	channelOf(McpContract, "addFromManifest"),
	channelOf(McpContract, "removeServer"),
	channelOf(McpContract, "removeUserSkill"),
	// 3. 自定义 Bot 定义修改与审批
	channelOf(BotsContract, "save"),
	channelOf(BotsContract, "copyBuiltin"),
	channelOf(BotsContract, "remove"),
	channelOf(BotsContract, "approve"),
	channelOf(BotsContract, "createFromProposal"),
	// 4. SSH 主机配置与远端终端
	channelOf(ComputeContract, "saveHost"),
	channelOf(ComputeContract, "removeHost"),
	channelOf(ComputeContract, "openTerminal"),
	channelOf(ComputeContract, "writeTerminal"),
	channelOf(ComputeContract, "closeTerminal"),
	// 5. 完全放行模式与信任提升
	channelOf(PermissionsContract, "save"),
	channelOf(PermissionsContract, "reset"),
	channelOf(PermissionsContract, "respondTrust"),
	channelOf(PermissionsContract, "trustReview"),
	channelOf(PermissionsContract, "allowedRevoke"),
	channelOf(PermissionsContract, "openLocation"),
	// 6. 宿主原生弹窗 / 外部打开 / 技能仓更新 / MobileLink 自身管理写接口
	channelOf(AppContract, "pickPath"),
	channelOf(AppContract, "pickDirectory"),
	channelOf(AppContract, "saveFileDialog"),
	channelOf(AppContract, "pickBackgroundImage"),
	channelOf(AppContract, "openExternal"),
	channelOf(AppContract, "resourceOpenExternal"),
	channelOf(AppContract, "fileAction"),
	channelOf(AppContract, "setAttentionBadge"),
	channelOf(AppContract, "checkForUpdates"),
	channelOf(AppContract, "downloadUpdate"),
	channelOf(AppContract, "installUpdate"),
	channelOf(AppContract, "checkResearchSkills"),
	channelOf(AppContract, "updateResearchSkills"),
	channelOf(AppContract, "restartForResearchSkills"),
	channelOf(AppContract, "addSkillRepository"),
	channelOf(AppContract, "checkSkillRepository"),
	channelOf(AppContract, "updateSkillRepository"),
	channelOf(AppContract, "removeSkillRepository"),
	channelOf(AppContract, "saveKnowledgeVaultConfig"),
	channelOf(MobileLinkContract, "setPrefs"),
	channelOf(MobileLinkContract, "refreshOtp"),
	channelOf(MobileLinkContract, "revokeDevice"),
]);

/** readonly 模式下仅放行的只读查询白名单。 */
const READONLY_ALLOWED_CHANNELS = new Set<string>([
	// Sessions 只读
	channelOf(SessionsContract, "listSessions"),
	channelOf(SessionsContract, "listAllSessions"),
	channelOf(SessionsContract, "openSession"),
	channelOf(SessionsContract, "getContextUsage"),
	channelOf(SessionsContract, "getContextBreakdown"),
	channelOf(SessionsContract, "getContextSegment"),
	channelOf(SessionsContract, "getFollowUpMessages"),
	channelOf(SessionsContract, "listSlashCommands"),
	channelOf(SessionsContract, "listSlashCommandsForCwd"),
	channelOf(SessionsContract, "getLoadedResources"),
	channelOf(SessionsContract, "getSessionMessages"),
	channelOf(SessionsContract, "peekSubagentMessages"),
	channelOf(SessionsContract, "getTodos"),
	channelOf(SessionsContract, "listModels"),
	channelOf(SessionsContract, "listProjectFiles"),
	// Items / Handoffs / Dispatch / Bots / Subagents 只读
	channelOf(ItemsContract, "listItems"),
	channelOf(ItemsContract, "getItem"),
	channelOf(ItemsContract, "listWaits"),
	channelOf(HandoffsContract, "get"),
	channelOf(HandoffsContract, "list"),
	channelOf(HandoffsContract, "signingStatus"),
	channelOf(DispatchContract, "listDispatchEvents"),
	channelOf(DispatchContract, "listUpcomingRuns"),
	channelOf(BotsContract, "list"),
	channelOf(BotsContract, "get"),
	channelOf(BotsContract, "runs"),
	channelOf(SubagentsContract, "list"),
	channelOf(SubagentsContract, "runs"),
	// Knowledge / Memory / ProjectSpace / ResourceBriefs 只读
	channelOf(KnowledgeReadContract, "query"),
	channelOf(MemoryContract, "getStatus"),
	channelOf(MemoryContract, "list"),
	channelOf(MemoryContract, "entries"),
	channelOf(MemoryContract, "findBySource"),
	channelOf(ProjectSpaceContract, "listProjects"),
	channelOf(ProjectSpaceContract, "getProjectMeta"),
	channelOf(ProjectSpaceContract, "readProjectAgents"),
	channelOf(ResourceBriefsContract, "getResourceBriefs"),
	// Compute / BackgroundJobs 只读
	channelOf(ComputeContract, "listHosts"),
	channelOf(ComputeContract, "listSshConfig"),
	channelOf(ComputeContract, "getHost"),
	channelOf(ComputeContract, "getHealthSnapshot"),
	channelOf(ComputeContract, "listJobs"),
	channelOf(ComputeContract, "getJob"),
	channelOf(ComputeContract, "getLogs"),
	channelOf(ComputeContract, "getTerminal"),
	channelOf(ComputeContract, "getOnboardingStatus"),
	channelOf(BackgroundJobsContract, "getBackgroundJobsStatus"),
	// Settings / Permissions / MCP / Packages / App / MobileLink 只读
	channelOf(SettingsContract, "listProviders"),
	channelOf(SettingsContract, "getModelPrefs"),
	channelOf(SettingsContract, "getSummaryModel"),
	channelOf(SettingsContract, "getSearchModel"),
	channelOf(SettingsContract, "getTranslationModel"),
	channelOf(SettingsContract, "listSubagents"),
	channelOf(SettingsContract, "getRuntimeEnvironmentStatus"),
	channelOf(ExtensionCredentialsContract, "status"),
	channelOf(ExtensionCredentialsContract, "zoteroStatus"),
	channelOf(InstitutionalContract, "getStatus"),
	channelOf(DecisionModelContract, "getDecisionModelSettings"),
	channelOf(PermissionsContract, "load"),
	channelOf(PermissionsContract, "auditTail"),
	channelOf(PermissionsContract, "getConfig"),
	channelOf(PermissionsContract, "getMode"),
	channelOf(PermissionsContract, "contextManagerGetConfig"),
	channelOf(PermissionsContract, "channelWatchGetConfig"),
	channelOf(PermissionsContract, "trustGet"),
	channelOf(PermissionsContract, "allowedList"),
	channelOf(McpContract, "getStatus"),
	channelOf(McpContract, "getConfig"),
	channelOf(PackagesContract, "searchCatalog"),
	channelOf(PackagesContract, "latestPackageVersions"),
	channelOf(PackagesContract, "pluginPackageMetadata"),
	channelOf(PackagesContract, "listConfiguredPackages"),
	channelOf(PackagesContract, "listPluginSources"),
	channelOf(AppContract, "getInfo"),
	channelOf(AppContract, "getDailyDir"),
	channelOf(AppContract, "filePreview"),
	channelOf(AppContract, "htmlPreviewUrl"),
	channelOf(AppContract, "getFigureAnnotations"),
	channelOf(AppContract, "hostEnvironment"),
	channelOf(AppContract, "loadTabs"),
	channelOf(AppContract, "loadUiState"),
	channelOf(AppContract, "getResearchSkillStatus"),
	channelOf(AppContract, "listSkillRepositories"),
	channelOf(AppContract, "formalKnowledgeVault"),
	channelOf(AppContract, "getKnowledgeVaultConfig"),
	channelOf(MobileLinkContract, "getState"),
]);

const PERMISSION_SET_MODE_CHANNEL = channelOf(PermissionsContract, "setMode");

/** 服务端 beforeInvoke 硬隔离：校验移动端调用是否允许执行。 */
export function assertMobileMethodAllowed(
	channel: string,
	args: readonly unknown[],
	accessMode: MobileAccessMode,
): void {
	if (DESKTOP_ONLY_CHANNELS.has(channel)) {
		throw new MobileGatewayPolicyError(
			"mobile_desktop_only",
			channel,
			`Channel ${channel} is restricted to the desktop host`,
		);
	}
	if (channel === PERMISSION_SET_MODE_CHANNEL && args[1] === "fullAccess") {
		throw new MobileGatewayPolicyError(
			"mobile_desktop_only",
			channel,
			"Switching to fullAccess mode is restricted to the desktop host",
		);
	}
	if (accessMode === "readonly" && !READONLY_ALLOWED_CHANNELS.has(channel)) {
		throw new MobileGatewayPolicyError(
			"mobile_readonly_blocked",
			channel,
			`Channel ${channel} is blocked while mobile link is in readonly mode`,
		);
	}
}
