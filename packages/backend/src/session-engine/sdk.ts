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
export { classify as classifySystemOne } from "@earendil-works/pi-ai/api/typesafe-system-one";
export { builtinProviders } from "@earendil-works/pi-ai/providers/all";
export type {
	AgentSession,
	DefaultProjectTrust,
	EventBus,
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	ExtensionUIContext,
	InlineExtension,
	LoadExtensionsResult,
	LoadedMcpConfig,
	McpExposure,
	McpExtensionOptions,
	McpServerConfig,
	McpServerEntry,
	ModelRuntime,
	ProjectTrustStore,
	ProjectTrustUpdate,
	SessionEntry,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
export {
	createAgentSession,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	DefaultPackageManager,
	DefaultResourceLoader,
	getAgentDir,
	hasTrustRequiringProjectResources,
	loadSkills,
	parseFrontmatter,
	parseSessionEntries,
	SessionManager,
	SettingsManager,
	Theme,
} from "@earendil-works/pi-coding-agent";
/** Pi's built-in `tool_search`: loads `deferred`/`codemode` tools the session already registered. */
export const TOOL_SEARCH_TOOL_NAME = "tool_search";
export {
	ANTIGRAVITY_ACP_PROVIDER_ID,
	clearAntigravityAcpCredentialsForProvider,
	createAntigravityAcpExtensionFactory,
} from "./antigravity-acp";
