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
	Extension,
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
export { createAntigravityProvider } from "./antigravity/provider";
export {
	ANTIGRAVITY_API,
	ANTIGRAVITY_PROVIDER_ID,
	AntigravityError,
	safeAntigravityError,
} from "./antigravity/types";

/** Host-only callback type from the pinned ResourceLoader constructor, never plugin-supplied JSON. */
export type HostExtensionSelectionReceipt = Parameters<
	NonNullable<
		ConstructorParameters<
			typeof import("@earendil-works/pi-coding-agent").DefaultResourceLoader
		>[0]["hostExtensionSelection"]
	>
>[0];

/** Pinned host-only export association; never accepted through plugin JSON. */
export type HostExportInput = Parameters<
	NonNullable<import("@earendil-works/pi-coding-agent").CreateAgentSessionOptions["hostExportBoundary"]>
>[0];
export type HostExportProjection = Awaited<
	ReturnType<
		NonNullable<import("@earendil-works/pi-coding-agent").CreateAgentSessionOptions["hostExportBoundary"]>
	>
>;
