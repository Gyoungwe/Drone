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
	Context,
	Message,
	Model,
	ModelThinkingLevel,
	Tool,
} from "@earendil-works/pi-ai";
export { getSupportedThinkingLevels, validateToolArguments } from "@earendil-works/pi-ai";
export { classify as classifySystemOne } from "@earendil-works/pi-ai/api/typesafe-system-one";
export { builtinProviders } from "@earendil-works/pi-ai/providers/all";
export type {
	AgentSession,
	AgentSessionEvent,
	AgentToolResult,
	CreateAgentSessionOptions,
	CreateAgentSessionResult,
	DefaultProjectTrust,
	EventBus,
	Extension,
	ExtensionAPI,
	ExtensionContext,
	ExtensionUIContext,
	InlineExtension,
	LoadExtensionsResult,
	ModelRuntime,
	ProjectTrustStore,
	ProjectTrustUpdate,
	ResolvedCommand,
	ResourceLoader,
	SessionEntry,
	SlashCommandInfo,
	ToolCallEvent,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
export {
	createAgentSession,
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
	VERSION,
} from "@earendil-works/pi-coding-agent";
/** Pi's built-in `tool_search`: loads `deferred`/`codemode` tools the session already registered. */
export const TOOL_SEARCH_TOOL_NAME = "tool_search";
export { createAntigravityProvider } from "./antigravity/provider";
export {
	ANTIGRAVITY_API,
	ANTIGRAVITY_PROVIDER_ID,
	AntigravityError,
	safeAntigravityError,
} from "./antigravity/types";
