import type { SkillCatalogEntry } from "./host-types.ts";
import type { McpReloadReceipt } from "./types-mcp.ts";

export type SkillCatalogSourceId =
	| "k-dense-scientific"
	| "deepmind-science-skills"
	| "gptomics-bioskills"
	| "nvidia-bionemo"
	| "posit-skills"
	| "ai-research-skills"
	| "k-dense-writer"
	| "skills-sh"
	| "custom";

export interface SkillCatalogSourceInfo {
	readonly id: SkillCatalogSourceId;
	readonly label: string;
	readonly repo: string;
	readonly description: string;
	readonly license: string;
	readonly kind: "agentskills" | "claude-marketplace" | "pi-packages" | "skills-sh";
	readonly homepage: string;
	readonly direction: string;
	readonly tier?: "primary" | "fallback";
	readonly rootPrefix?: string;
	readonly archived?: boolean;
}

export interface RemoteSkillCatalogItem {
	readonly id: string;
	readonly slug: string;
	readonly name: string;
	readonly description: string;
	readonly sourceId: string;
	readonly sourceRepo: string;
	readonly subdirPath: string;
	readonly ref: string;
	readonly commitSha?: string | null;
	readonly license: string;
	readonly tags: readonly string[];
	readonly hasScripts: boolean;
	readonly installed: boolean;
	readonly installedScope?: "global" | "project" | null;
	readonly homepageUrl: string;
	readonly installSpec: string;
	readonly installs?: number;
	readonly auditSummary?: string | null;
}

export interface SkillCatalogBrowseParams {
	readonly source?: string;
	readonly query?: string;
	readonly refresh?: boolean;
}

export interface SkillCatalogBrowseResult {
	readonly sources: readonly SkillCatalogSourceInfo[];
	readonly activeSource: string;
	readonly items: readonly RemoteSkillCatalogItem[];
	readonly totalCount: number;
	readonly cached: boolean;
	readonly warning?: string | null;
}

export interface PluginBundleSkillPreview {
	readonly slug: string;
	readonly name: string;
	readonly fileCount: number;
}
export interface PluginBundleMcpPreview {
	readonly name: string;
	readonly transport: "https" | "stdio";
	readonly url?: string;
	readonly command?: string;
	readonly args?: readonly string[];
	readonly exposure: "deferred" | "codemode";
	readonly blockedReason?: string;
	readonly installed?: boolean;
}
export interface PluginBundleSummary {
	readonly isCompositePlugin: boolean;
	readonly skills: readonly PluginBundleSkillPreview[];
	readonly mcpServers: readonly PluginBundleMcpPreview[];
	readonly skippedClaudeHooks: readonly string[];
	readonly skippedClaudeCommands: readonly string[];
}

export interface InstallSkillInput {
	readonly dryRun?: boolean;
	readonly installMcp?: boolean;
	readonly mcpExposure?: "deferred" | "codemode";
	readonly source: string;
	readonly slug?: string;
	readonly scope?: "global" | "project";
	readonly projectCwd?: string;
	readonly previewOnly?: boolean;
	readonly overwrite?: boolean;
}

export interface InstallSkillScriptFile {
	readonly relativePath: string;
	readonly sizeBytes: number;
	readonly sha256: string;
	readonly previewLines: readonly string[];
}

export interface InstallSkillFinding {
	readonly severity: "block" | "warn";
	readonly code: string;
	readonly file: string;
	readonly message: string;
}

export interface InstallSkillResult {
	readonly pluginBundle?: PluginBundleSummary;
	readonly ok: boolean;
	readonly previewOnly: boolean;
	readonly slug: string;
	readonly name: string;
	readonly description: string;
	readonly sourceRepo?: string | null;
	readonly commitSha?: string | null;
	readonly license: string;
	readonly scope: "global" | "project";
	readonly targetPath: string;
	readonly fileCount: number;
	readonly totalBytes: number;
	readonly hasScripts: boolean;
	readonly requiresScriptApproval: true;
	readonly scriptsReview: readonly InstallSkillScriptFile[];
	readonly securityFindings: readonly InstallSkillFinding[];
	readonly skippedUnsupported: readonly string[];
	readonly blocked: boolean;
	readonly installedSkill?: SkillCatalogEntry | null;
}

export interface RemoveSkillInput {
	readonly id: string;
}

export interface RemoveSkillResult {
	readonly ok: true;
	readonly removedId: string;
}

export interface DroneSourceLockFileEntry {
	path: string;
	sha256: string;
	sizeBytes: number;
}

export interface DroneSourceLockV1 {
	version: 1;
	schemaVersion: 1;
	sourceId?: string;
	sourceRepo?: string;
	sourceUrl: string;
	ref?: string;
	subdirPath?: string;
	commitSha?: string;
	slug: string;
	installedAt: string;
	importedAt: string;
	scannedAt: string;
	updatedAt?: string;
	lastCheckedAt?: string;
	etag?: string;
	hasScripts: boolean;
	requiresScriptApproval: true;
	license?: string;
	files: DroneSourceLockFileEntry[];
}

export interface SkillRepoUpdateCheckItem {
	readonly repo: string;
	readonly installedCommit: string | null;
	readonly latestCommit: string | null;
	readonly updateAvailable: boolean;
	readonly skillNames: readonly string[];
	readonly error?: string;
}

export interface SkillRepoUpdateCheckResult {
	readonly repos: readonly SkillRepoUpdateCheckItem[];
	readonly checkedAt: string;
}

export interface SkillRepoUpdateInput {
	readonly repo: string;
}

export interface SkillRepoUpdateResult {
	readonly repo: string;
	readonly updated: readonly string[];
	readonly skipped: readonly string[];
	readonly failed: ReadonlyArray<{ readonly name: string; readonly error: string }>;
	readonly commit?: string;
}

export interface SkillTranslateInput {
	readonly batchSize?: number;
	readonly skillIds?: readonly string[];
}

export interface SkillTranslateResult {
	readonly translatedCount: number;
	readonly remainingCount: number;
	readonly totalPendingBefore: number;
	readonly modelRef: string | null;
	readonly error?: string;
	readonly updatedSkills: readonly SkillCatalogEntry[];
}

export interface SkillsCheckUpdatesInput {
	readonly force?: boolean;
	readonly skillId?: string;
	readonly repo?: string;
}

export interface SkillUpdateCheckItem {
	readonly id: string;
	readonly scope: "global" | "project";
	readonly repo: string;
	readonly currentCommit: string | null;
	readonly latestCommit: string | null;
	readonly updateAvailable: boolean;
	readonly commitMessage?: string;
	readonly error?: string;
}

export interface SkillsCheckUpdatesResult {
	readonly checkedAt: string;
	readonly rateLimited?: boolean;
	readonly skills: readonly SkillUpdateCheckItem[];
	readonly repos: readonly SkillRepoUpdateCheckItem[];
}

export interface SkillsUpdateInput {
	readonly ids?: readonly string[];
	readonly repo?: string;
	readonly previewOnly?: boolean;
	readonly targetCommit?: string;
}

export interface SkillUpdateDiffItem {
	readonly id: string;
	readonly repo: string;
	readonly oldCommit: string | null;
	readonly newCommit: string;
	readonly filesAdded: number;
	readonly filesModified: number;
	readonly filesRemoved: number;
	readonly newScripts: readonly InstallSkillScriptFile[];
	readonly securityFindings: readonly InstallSkillFinding[];
	readonly blocked: boolean;
}

export interface SkillsUpdateResult {
	readonly previewOnly: boolean;
	readonly diffs: readonly SkillUpdateDiffItem[];
	readonly updated: readonly string[];
	readonly skipped: readonly string[];
	readonly failed: ReadonlyArray<{ readonly name: string; readonly error: string }>;
	readonly reloadReceipt?: McpReloadReceipt;
	readonly reloadError?: string;
}

export interface SkillsAuditRedundancyInput {
	readonly cwd?: string;
}

export interface SkillsArchiveRedundantInput {
	readonly itemIds: readonly string[];
	readonly cwd?: string;
}

export interface SkillsRestoreArchiveInput {
	readonly archiveId: string;
	readonly itemIds?: readonly string[];
}

export interface SkillsRestoreArchiveResult {
	readonly archiveId: string;
	readonly restored: readonly unknown[];
	readonly remainingCount: number;
	readonly status?: "restored" | "partial_restore";
	readonly errorCode?: "PARTIAL_RESTORE";
	readonly restoredItems?: readonly string[];
	readonly remainingItems?: readonly string[];
	readonly cleanupError?: string;
	readonly reloadReceipt?: McpReloadReceipt;
	readonly reloadError?: string;
}

export interface NshSkillsRpcMethods {
	"skills.checkUpdates": (input?: SkillsCheckUpdatesInput) => Promise<SkillsCheckUpdatesResult>;
	"skills.update": (input?: SkillsUpdateInput) => Promise<SkillsUpdateResult>;
	"skills.auditRedundancy": (input?: SkillsAuditRedundancyInput) => Promise<unknown>;
	"skills.archiveRedundant": (input: SkillsArchiveRedundantInput) => Promise<unknown>;
	"skills.restoreArchive": (input: SkillsRestoreArchiveInput) => Promise<SkillsRestoreArchiveResult>;
}
