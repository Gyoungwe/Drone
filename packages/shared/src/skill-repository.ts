/** A user-managed source of one or more SKILL.md files; `url` is a single raw https SKILL.md. */
export type SkillRepositoryKind = "git" | "local" | "url";

export interface SkillRepositoryAddInput {
	kind: SkillRepositoryKind;
	/** HTTPS/SSH Git URL (git), absolute directory (local) or https URL of one SKILL.md (url). */
	source: string;
	/** Branch or ref used for Git sources. Defaults to the repository's default branch. */
	ref?: string;
	/** Optional repository-relative directory containing skills. */
	subpath?: string;
	/** User supplied SPDX/license description or a clear permission basis. */
	license: string;
	/** URL or local path to the license/permission evidence. */
	licenseEvidence?: string;
	/** Optional display name. */
	name?: string;
	/** Required for `url`: SHA-256 from `previewSkillUrl` that the user confirmed. */
	sha256?: string;
}

/** Read-only result of `previewSkillUrl`, shown to the user before adding a single SKILL.md. */
export interface SkillUrlPreview {
	url: string;
	finalUrl: string;
	sha256: string;
	bytes: number;
	name: string;
	description: string;
}

export type SkillRepositoryStatus = "ready" | "update-available" | "error";

/** Redacted repository state returned over the renderer IPC boundary. */
export interface SkillRepositoryRecord {
	id: string;
	name: string;
	kind: SkillRepositoryKind;
	source: string;
	ref?: string;
	subpath?: string;
	license: string;
	licenseEvidence?: string;
	status: SkillRepositoryStatus;
	skillCount: number;
	lastCheckedAt?: string;
	lastAppliedAt?: string;
	lastError?: string;
	updateAvailable?: boolean;
	/** `url` sources: SHA-256 of the installed SKILL.md. */
	sha256?: string;
}

export interface SkillRepositoryCheckResult {
	repository: SkillRepositoryRecord;
	changedFiles: string[];
}

export interface SkillRepositoryUpdateResult {
	repository: SkillRepositoryRecord;
	changedFiles: string[];
	restartedRequired: true;
}
