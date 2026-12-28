/**
 * Runtime SDK gateway for the backend.
 *
 * A3 keeps Pi SDK value imports in the session-engine boundary. Domain
 * services consume these small re-exports instead of importing the SDK
 * directly, so the host can replace the session engine without reopening the
 * dependency boundary.
 */

import { createRequire } from "node:module";
import type { CredentialStore } from "@earendil-works/pi-ai";

export type { CredentialStore } from "@earendil-works/pi-ai";
export { createProvider, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
export { classify as classifyTypesafeSystemOne } from "@earendil-works/pi-ai/api/typesafe-system-one";
export { builtinProviders } from "@earendil-works/pi-ai/providers/all";

const piCoreRequire = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const piAuthStorageModule = piCoreRequire("./core/auth-storage.js") as {
	AuthStorage: { create(authPath?: string): CredentialStore };
};

export function createFileAuthCredentialStore(authPath?: string): CredentialStore {
	return piAuthStorageModule.AuthStorage.create(authPath);
}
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
	McpTransportFactory,
	ProjectTrustUpdate,
	SessionEntry,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
export {
	createAgentSession,
	createBashToolDefinition,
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
export { isMcpInputSchemaDeclarable } from "@earendil-works/pi-mcp";
/** Pi's built-in `tool_search`: loads `deferred`/`codemode` tools the session already registered. */
export const TOOL_SEARCH_TOOL_NAME = "tool_search";
