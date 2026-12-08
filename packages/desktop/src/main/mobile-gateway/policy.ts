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
export const DESKTOP_ONLY_CHANNELS: ReadonlySet<string> = new Set<string>([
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
	channelOf(SettingsContract, "setProviderHidden"),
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
	channelOf(DecisionModelContract, "exportDecisionCorpus"),
	channelOf(DecisionModelContract, "clearDecisionCorpus"),
	channelOf(DecisionModelContract, "resolveDecisionOutcome"),
	channelOf(DecisionModelContract, "installLocalLayaModel"),
	channelOf(DecisionModelContract, "cancelLocalLayaInstall"),
	channelOf(DecisionModelContract, "uninstallLocalLayaModel"),
	channelOf(DecisionModelContract, "importLocalLayaModel"),
	// 2. 扩展与 MCP 安装/变更
	channelOf(PackagesContract, "installPackage"),
	channelOf(PackagesContract, "updatePackage"),
	channelOf(PackagesContract, "rollbackPackage"),
	channelOf(PackagesContract, "removePackage"),
	channelOf(PackagesContract, "previewPluginSource"),
	channelOf(PackagesContract, "installPluginSource"),
	channelOf(PackagesContract, "updateInstalledSkill"),
	channelOf(PackagesContract, "updateThirdPartyNpmPackage"),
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
	channelOf(ComputeContract, "probeHost"),
	channelOf(ComputeContract, "openTerminal"),
	channelOf(ComputeContract, "getTerminal"),
	channelOf(ComputeContract, "writeTerminal"),
	channelOf(ComputeContract, "closeTerminal"),
	// 5. 完全放行模式、课题名册边界与信任提升
	channelOf(PermissionsContract, "respondTrust"),
	channelOf(PermissionsContract, "trustReview"),
	channelOf(PermissionsContract, "allowedRevoke"),
	channelOf(ProjectSpaceContract, "addProject"),
	channelOf(ProjectSpaceContract, "removeProject"),
	channelOf(ProjectSpaceContract, "importLegacyProjects"),
	// 6. 宿主原生弹窗 / 外部打开 / 本地拖拽导入 / 技能仓更新 / MobileLink 全部管理接口
	channelOf(AppContract, "importDroppedFile"),
	channelOf(AppContract, "pickPath"),
	channelOf(AppContract, "pickDirectory"),
	channelOf(AppContract, "saveFileDialog"),
	channelOf(AppContract, "pickBackgroundImage"),
	channelOf(AppContract, "openExternal"),
	channelOf(AppContract, "resourceOpenExternal"),
	channelOf(AppContract, "fileAction"),
	channelOf(AppContract, "setAttentionBadge"),
	channelOf(AppContract, "bootstrapBioEnv"),
	channelOf(AppContract, "checkForUpdates"),
	channelOf(AppContract, "downloadUpdate"),
	channelOf(AppContract, "installUpdate"),
	channelOf(AppContract, "upgradeHomebrewShell"),
	channelOf(AppContract, "checkResearchSkills"),
	channelOf(AppContract, "updateResearchSkills"),
	channelOf(AppContract, "restartForResearchSkills"),
	channelOf(AppContract, "previewSkillUrl"),
	channelOf(AppContract, "addSkillRepository"),
	channelOf(AppContract, "checkSkillRepository"),
	channelOf(AppContract, "updateSkillRepository"),
	channelOf(AppContract, "removeSkillRepository"),
	channelOf(AppContract, "saveKnowledgeVaultConfig"),
	channelOf(KnowledgeReadContract, "act"),
	channelOf(MobileLinkContract, "getState"),
	channelOf(MobileLinkContract, "setPrefs"),
	channelOf(MobileLinkContract, "refreshOtp"),
	channelOf(MobileLinkContract, "revokeDevice"),
	channelOf(SessionsContract, "archiveSession"),
	channelOf(SessionsContract, "unarchiveSession"),
]);

/** readonly 模式下仅放行的只读查询白名单。 */
export const READONLY_ALLOWED_CHANNELS: ReadonlySet<string> = new Set<string>([
	// Sessions 只读
	channelOf(SessionsContract, "listSessions"),
	channelOf(SessionsContract, "listAllSessions"),
	channelOf(SessionsContract, "openSession"),
	channelOf(SessionsContract, "getContextUsage"),
	channelOf(SessionsContract, "getContextBreakdown"),
	channelOf(SessionsContract, "getContextSegment"),
	channelOf(SessionsContract, "getFollowUpMessages"),
	channelOf(SessionsContract, "getPendingQueue"),
	channelOf(SessionsContract, "listSlashCommands"),
	channelOf(SessionsContract, "listSlashCommandsForCwd"),
	channelOf(SessionsContract, "getLoadedResources"),
	channelOf(SessionsContract, "getSessionMessages"),
	channelOf(SessionsContract, "peekSubagentMessages"),
	channelOf(SessionsContract, "getTodos"),
	channelOf(SessionsContract, "listModels"),
	channelOf(SessionsContract, "listProjectFiles"),
	channelOf(SessionsContract, "listArchivedSessionIds"),
	// Items / Handoffs / Dispatch / Bots / Subagents 只读
	channelOf(ItemsContract, "listItems"),
	channelOf(ItemsContract, "getItem"),
	channelOf(ItemsContract, "listWaits"),
	channelOf(HandoffsContract, "get"),
	channelOf(HandoffsContract, "list"),
	channelOf(DispatchContract, "listDispatchEvents"),
	channelOf(DispatchContract, "listUpcomingRuns"),
	channelOf(BotsContract, "list"),
	channelOf(BotsContract, "get"),
	channelOf(BotsContract, "runs"),
	channelOf(SubagentsContract, "list"),
	channelOf(SubagentsContract, "runs"),
	// Knowledge / Memory / ProjectSpace / ResourceBriefs 只读
	channelOf(KnowledgeReadContract, "query"),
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
	channelOf(DecisionModelContract, "getDecisionCorpusStats"),
	channelOf(DecisionModelContract, "listPendingMemoryProposals"),
	channelOf(PermissionsContract, "getConfig"),
	channelOf(PermissionsContract, "getMode"),
	channelOf(PermissionsContract, "contextManagerGetConfig"),
	channelOf(PermissionsContract, "channelWatchGetConfig"),
	channelOf(PermissionsContract, "trustGet"),
	channelOf(PermissionsContract, "listPendingPrompts"),
	channelOf(PermissionsContract, "allowedList"),
	channelOf(McpContract, "getStatus"),
	channelOf(McpContract, "getConfig"),
	channelOf(PackagesContract, "searchCatalog"),
	channelOf(PackagesContract, "latestPackageVersions"),
	channelOf(PackagesContract, "pluginPackageMetadata"),
	channelOf(PackagesContract, "listConfiguredPackages"),
	channelOf(PackagesContract, "listPluginSources"),
	channelOf(PackagesContract, "checkThirdPartyNpmUpdates"),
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
]);

/** 严禁向移动端 WebSocket 广播或写入 512 重放环的桌面敏感事件（防 OTP、OAuth 登录、信任请求与 SSH 终端输出泄露）。 */
const BLOCKED_BROADCAST_CHANNELS = new Set<string>([
	channelOf(MobileLinkContract, "changed"),
	channelOf(SettingsContract, "loginEvent"),
	channelOf(PermissionsContract, "trustRequest"),
	channelOf(ComputeContract, "terminalOutput"),
	channelOf(ComputeContract, "terminalClosed"),
]);

const PERMISSION_SET_MODE_CHANNEL = channelOf(PermissionsContract, "setMode");
const APP_SAVE_UI_STATE_CHANNEL = channelOf(AppContract, "saveUiState");
const GET_DECISION_MODEL_SETTINGS_CHANNEL = channelOf(DecisionModelContract, "getDecisionModelSettings");
const LOCAL_LAYA_PROGRESS_CHANNEL = channelOf(DecisionModelContract, "localLayaProgress");
const GET_PENDING_QUEUE_CHANNEL = channelOf(SessionsContract, "getPendingQueue");
const GET_FOLLOW_UP_CHANNEL = channelOf(SessionsContract, "getFollowUpMessages");
const CLEAR_QUEUE_CHANNEL = channelOf(SessionsContract, "clearQueue");
const QUEUE_ACTION_CHANNEL = channelOf(SessionsContract, "queueAction");
const SESSION_EVENT_CHANNEL = channelOf(SessionsContract, "event");

export function isMobileBroadcastBlocked(channel: string): boolean {
	return BLOCKED_BROADCAST_CHANNELS.has(channel);
}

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
	if (channel === PERMISSION_SET_MODE_CHANNEL && args[1] !== "default" && args[1] !== "strict") {
		throw new MobileGatewayPolicyError(
			"mobile_desktop_only",
			channel,
			"Switching to elevated permission mode is restricted to the desktop host",
		);
	}
	if (
		channel === APP_SAVE_UI_STATE_CHANNEL &&
		typeof args[0] === "object" &&
		args[0] !== null &&
		"desktop" in args[0] &&
		(args[0] as Record<string, unknown>).desktop !== undefined
	) {
		throw new MobileGatewayPolicyError(
			"mobile_desktop_only",
			channel,
			"Modifying desktop host preferences is restricted to the desktop host",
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

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

const ABSOLUTE_AT_ATTACHMENT_RE = /@(?:\/[^\s]+|[A-Za-z]:[\\/][^\s]+)/g;

function sanitizeMobileQueueText(text: string): string {
	return text.replaceAll(ABSOLUTE_AT_ATTACHMENT_RE, "[attachment]");
}

function sanitizeStringArray(raw: unknown): unknown {
	return Array.isArray(raw) ? raw.map((s) => (typeof s === "string" ? sanitizeMobileQueueText(s) : s)) : raw;
}

function sanitizeMobilePendingItem(raw: unknown): unknown {
	if (!isPlainObject(raw)) return raw;
	const item: Record<string, unknown> = {
		id: raw.id,
		kind: raw.kind,
		pendingOrder: raw.pendingOrder,
		text: typeof raw.text === "string" ? sanitizeMobileQueueText(raw.text) : "",
		createdAt: raw.createdAt,
	};
	if (typeof raw.attachmentCount === "number" && raw.attachmentCount > 0) {
		item.attachmentCount = raw.attachmentCount;
	}
	return item;
}

/** 纯函数脱敏：避免经手机网关返回宿主机绝对路径（保留渲染所需的其余字段）。 */
export function redactMobileInvokeResult(channel: string, data: unknown): unknown {
	if (channel === GET_PENDING_QUEUE_CHANNEL && Array.isArray(data))
		return data.map(sanitizeMobilePendingItem);
	if (channel === GET_FOLLOW_UP_CHANNEL && Array.isArray(data)) return sanitizeStringArray(data);
	if (channel === CLEAR_QUEUE_CHANNEL && isPlainObject(data)) {
		return {
			...data,
			steering: sanitizeStringArray(data.steering),
			followUp: sanitizeStringArray(data.followUp),
		};
	}
	if (channel === QUEUE_ACTION_CHANNEL && isPlainObject(data)) {
		const next: Record<string, unknown> = { ...data };
		if (Array.isArray(data.pending)) next.pending = data.pending.map(sanitizeMobilePendingItem);
		if (typeof data.takenBackText === "string")
			next.takenBackText = sanitizeMobileQueueText(data.takenBackText);
		return next;
	}
	if (channel !== GET_DECISION_MODEL_SETTINGS_CHANNEL || !isPlainObject(data)) return data;
	const redacted: Record<string, unknown> = { ...data, localModelDir: null };
	if (isPlainObject(data.localLaya)) redacted.localLaya = { ...data.localLaya, modelDir: null };
	return redacted;
}

/** 纯函数脱敏：避免经手机网关广播或 512 重放环泄露宿主机绝对路径。 */
export function redactMobileBroadcastPayload(channel: string, payload: unknown): unknown {
	if (channel === LOCAL_LAYA_PROGRESS_CHANNEL && isPlainObject(payload)) {
		return { ...payload, modelDir: null };
	}
	if (channel === SESSION_EVENT_CHANNEL && isPlainObject(payload) && isPlainObject(payload.event)) {
		const ev = payload.event;
		if (ev.type === "queue_update") {
			return {
				...payload,
				event: {
					...ev,
					steering: sanitizeStringArray(ev.steering),
					followUp: sanitizeStringArray(ev.followUp),
					...(Array.isArray(ev.pendingMessages)
						? { pendingMessages: ev.pendingMessages.map(sanitizeMobilePendingItem) }
						: {}),
				},
			};
		}
	}
	return payload;
}
