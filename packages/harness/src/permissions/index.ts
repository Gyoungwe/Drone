export { type PermissionAuditEntry, PermissionAuditLog, permissionAuditPath } from "./audit.ts";
export {
	collectBashCandidates,
	collectBashSegments,
	extractShellExecArg,
	extractSubstitutions,
	splitShellSegments,
} from "./bash-chain.ts";
export {
	BOT_APPROVALS_FILE,
	guardBotDefinitions,
	guardBotToolCall,
	touchesBotApprovalRecord,
} from "./bot-guard.ts";
export { afterOptions, base, commandWords, shellWords } from "./command-words.ts";
export {
	createPermissionConfigLoader,
	DEFAULT_PERMISSION_CONFIG,
	loadPermissionConfig,
	mergeWithDefaults,
	PERMISSION_SELF_PROTECTION_PATTERNS,
	type PermissionConfig,
	type PermissionMode,
	type PermissionSettingsIssue,
	type PermissionSettingsIssueCode,
	parseConfig,
	permissionConfigPath,
	type SerializedPermissionConfig,
	serializeConfig,
	validateConfig,
} from "./config.ts";
export {
	confirmViaUi,
	PERMISSION_OPTION_DENY,
	PERMISSION_OPTION_ONCE,
	PERMISSION_OPTION_PROJECT,
	PERMISSION_OPTION_SESSION,
	type PermissionConfirm,
	type PermissionRequestKind,
	type PermissionRequestMeta,
	type UiConfirmContext,
} from "./confirm.ts";
export { commandName, downloadExecPipeline, downloadExecWords } from "./download-exec.ts";
export { evaluatedText, evaluatePermissionCall, type PermissionEvalDeps } from "./evaluate.ts";
export {
	makePermissionGateExtensions,
	type PermissionGateExtensions,
	type PermissionGateOptions,
	type PermissionModeRef,
	placeFinalPermissionCheckLast,
	type RegisterPermissionsOptions,
	registerPermissions,
} from "./extension.ts";
export {
	type IrreversibleHit,
	type IrreversibleKind,
	irreversibleCommand,
	irreversibleMessage,
} from "./irreversible.ts";
export {
	normalizePermissionMode,
	PERMISSION_MODE_CHANNEL,
	PERMISSION_MODE_ENTRY,
	PERMISSION_STATE_CHANNEL,
	type PermissionModeEvent,
	type PermissionModeInput,
	type PermissionModeState,
	type PermissionStateRequest,
	queryPermissionState,
	registerModeCommand,
	restoreModeFromBranch,
	subscribePermissionMode,
} from "./mode.ts";
export {
	bashAskTitle,
	evaluateBashCommand,
	evaluateBashSegment,
	evaluateRules,
	evaluateSegment,
	matchPattern,
	matchTextFor,
	memoryVerdict,
	type PermissionAction,
	type PermissionOutside,
	type PermissionRule,
	type PermissionRules,
	patternMatchesToolCall,
	suggestPattern,
	toolTargetPath,
} from "./pattern.ts";
export {
	attachTaskAuthorizationListeners,
	type PermissionEventBus,
	type TaskAuthorizationClaim,
	TaskAuthorizations,
} from "./task-authorization.ts";
export { canonicalTarget, taskWriteAllowed } from "./task-consent.ts";
export { isRmSegment, isTemporaryPath, rmSegmentExempt, temporaryRoots } from "./tmp-zone.ts";
export {
	createWorkspacesLoader,
	emptyWorkspaces,
	loadWorkspaces,
	rememberProjectPattern,
	type WorkspaceProjectEntry,
	type WorkspacesConfig,
	workspaceConfigPath,
} from "./workspaces.ts";
