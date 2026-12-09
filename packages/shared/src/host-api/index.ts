import type { AppApi } from "./app";
import type { BackgroundJobsApi } from "./background-jobs";
import type { BotsApi } from "./bots";
import type { ComputeApi } from "./compute";
import type { DecisionModelApi } from "./decision-model";
import type { DispatchApi } from "./dispatch";
import type { ExtensionCredentialsApi } from "./extension-credentials";
import type { HandoffsApi } from "./handoffs";
import type { InstitutionalApi } from "./institutional";
import type { ItemsApi } from "./items";
import type { KnowledgeReadApi } from "./knowledge-read";
import type { McpApi } from "./mcp";
import type { MemoryApi } from "./memory";
import type { MobileLinkApi } from "./mobile-link";
import type { PackagesApi } from "./packages";
import type { PermissionsApi } from "./permissions";
import type { ProjectSpaceApi } from "./project-space";
import type { QuotaApi } from "./quota";
import type { ResourceBriefsApi } from "./resource-briefs";
import type { SessionsApi } from "./sessions";
import type { SettingsApi } from "./settings";
import type { SubagentsApi } from "./subagents";
import type { WorkspaceFilesApi } from "./workspace-files";

export * from "./app";
export * from "./background-jobs";
export * from "./bots";
export * from "./client";
export * from "./compute";
export * from "./context-breakdown";
export * from "./decision-model";
export * from "./define";
export * from "./dispatch";
export * from "./extension-credentials";
export * from "./handoff-evidence";
export * from "./handoffs";
export * from "./institutional";
export * from "./items";
export * from "./knowledge-read";
export * from "./mcp";
export * from "./memory";
export * from "./mobile-link";
export * from "./packages";
export * from "./permissions";
export * from "./project-space";
export * from "./quota";
export * from "./resource-briefs";
export * from "./sessions";
export * from "./settings";
export * from "./signing";
export * from "./subagents";
export * from "./workspace-files";

/** 渲染进程经 preload 暴露的 window.pi 类型 */
export interface PiApi
	extends SessionsApi<"desktop">,
		ComputeApi,
		ExtensionCredentialsApi,
		BackgroundJobsApi,
		DecisionModelApi,
		KnowledgeReadApi,
		SubagentsApi,
		BotsApi,
		HandoffsApi,
		DispatchApi,
		ItemsApi,
		InstitutionalApi,
		MemoryApi,
		MobileLinkApi,
		McpApi,
		PackagesApi,
		ProjectSpaceApi,
		QuotaApi,
		ResourceBriefsApi,
		SettingsApi,
		PermissionsApi,
		WorkspaceFilesApi,
		AppApi {}
