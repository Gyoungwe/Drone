import type { AppApi } from "./app";
import type { BackgroundJobsApi } from "./background-jobs";
import type { BotsApi } from "./bots";
import type { ComputeApi } from "./compute";
import type { DecisionModelApi } from "./decision-model";
import type { DispatchApi } from "./dispatch";
import type { HandoffsApi } from "./handoffs";
import type { InstitutionalApi } from "./institutional";
import type { McpApi } from "./mcp";
import type { MemoryApi } from "./memory";
import type { PackagesApi } from "./packages";
import type { PermissionsApi } from "./permissions";
import type { PluginCredentialsApi } from "./plugin-credentials";
import type { PluginDirectoryGrantsApi } from "./plugin-directory-grants";
import type { PluginRoutesApi } from "./plugin-routes";
import type { PluginRuntimeApi } from "./plugin-runtime";
import type { ProjectSpaceApi } from "./project-space";
import type { ResourceBriefsApi } from "./resource-briefs";
import type { SessionsApi } from "./sessions";
import type { SettingsApi } from "./settings";
import type { SubagentsApi } from "./subagents";
import type { UiPluginsApi } from "./ui-plugins";

export * from "./app";
export * from "./background-jobs";
export * from "./bots";
export * from "./compute";
export * from "./context-breakdown";
export * from "./decision-model";
export * from "./define";
export * from "./dispatch";
export * from "./evidence";
export * from "./handoff-evidence";
export * from "./handoffs";
export * from "./institutional";
export * from "./mcp";
export * from "./memory";
export * from "./packages";
export * from "./permissions";
export * from "./plugin-credentials";
export * from "./plugin-directory-grants";
export * from "./plugin-routes";
export * from "./plugin-runtime";
export * from "./project-space";
export * from "./resource-briefs";
export * from "./sessions";
export * from "./settings";
export * from "./signing";
export * from "./subagents";
export * from "./ui-plugins";

/** 渲染进程经 preload 暴露的 window.pi 类型 */
export interface PiApi
	extends SessionsApi<"desktop">,
		ComputeApi,
		PluginCredentialsApi,
		PluginDirectoryGrantsApi,
		BackgroundJobsApi,
		DecisionModelApi,
		PluginRoutesApi,
		SubagentsApi,
		BotsApi,
		HandoffsApi,
		DispatchApi,
		InstitutionalApi,
		MemoryApi,
		McpApi,
		UiPluginsApi,
		PluginRuntimeApi,
		PackagesApi,
		ProjectSpaceApi,
		ResourceBriefsApi,
		SettingsApi,
		PermissionsApi,
		AppApi {}
