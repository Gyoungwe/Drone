/**
 * Runtime SDK gateway for the backend.
 *
 * A3 keeps Pi SDK value imports in the session-engine boundary. Domain
 * services consume these small re-exports instead of importing the SDK
 * directly, so the host can replace the session engine without reopening the
 * dependency boundary.
 */

export type {
	ClassifierContext,
	ClassifierModel,
	ClassifierQuestion,
	ClassifierResult,
} from "@earendil-works/pi-ai";
export { createProvider, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
export { classify as classifySystemOne } from "@earendil-works/pi-ai/api/typesafe-system-one";
export { typesafeSystemOneApi } from "@earendil-works/pi-ai/api/typesafe-system-one.lazy";
export { builtinProviders } from "@earendil-works/pi-ai/providers/all";
export type {
	AgentSession,
	CreateAgentSessionOptions,
	CreateAgentSessionResult,
	DefaultProjectTrust,
	EventBus,
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	ExtensionToolContext,
	ExtensionUIContext,
	InlineExtension,
	LoadExtensionsResult,
	LoadedMcpConfig,
	McpExposure,
	McpExtensionOptions,
	McpServerConfig,
	McpServerEntry,
	ProjectTrustUpdate,
	SessionEntry,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
export {
	createAgentSession,
	createCodemodeExtension,
	createEventBus,
	createMcpExtension,
	createToolSearchExtension,
	DefaultPackageManager,
	DefaultResourceLoader,
	getAgentDir,
	hasTrustRequiringProjectResources,
	loadSkills,
	ModelRuntime,
	ProjectTrustStore,
	parseFrontmatter,
	parseSessionEntries,
	SessionManager,
	SettingsManager,
	Theme,
	VERSION as PI_SDK_VERSION,
} from "@earendil-works/pi-coding-agent";
/** Pi's built-in `tool_search`: loads `deferred`/`codemode` tools the session already registered. */
export const TOOL_SEARCH_TOOL_NAME = "tool_search";
export {
	ANTIGRAVITY_ACP_PROVIDER_ID,
	clearAntigravityAcpCredentialsForProvider,
	createAntigravityAcpExtensionFactory,
} from "./antigravity-acp";
