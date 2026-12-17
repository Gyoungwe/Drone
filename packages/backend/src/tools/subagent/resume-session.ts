import { lstatSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { SessionManager } from "../../session-engine/sdk";
import { canonicalizePath, isPathWithinRoot } from "./child-path";

/**
 * Validate that a requested `resumeSessionFile` is a real file strictly inside
 * `subagentSessionsRoot` with no symlink escape.
 */
export function resolveResumeSessionFile(resumeSessionFile: string, sessionsRoot: string): string {
	const trimmed = resumeSessionFile.trim();
	if (!trimmed || !isAbsolute(trimmed)) {
		throw new Error("resume-session-invalid: resumeSessionFile must be an absolute path");
	}
	let canonicalRoot: string;
	let canonicalFile: string;
	let targetNlink = 1;
	try {
		canonicalRoot = canonicalizePath(sessionsRoot);
		const rawStats = lstatSync(resolve(trimmed));
		if (rawStats.isSymbolicLink()) {
			throw new Error("resume-session-symlink: symlink resumeSessionFile is not allowed");
		}
		canonicalFile = canonicalizePath(trimmed);
		const targetStats = lstatSync(canonicalFile);
		if (!targetStats.isFile()) {
			throw new Error("resume-session-invalid: resumeSessionFile must reference a regular file");
		}
		targetNlink = targetStats.nlink;
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("resume-session-")) throw error;
		throw new Error(
			`resume-session-invalid: unable to open resumeSessionFile (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	if (!isPathWithinRoot(canonicalRoot, canonicalFile, true)) {
		throw new Error(
			`resume-session-outside-root: resumeSessionFile (${canonicalFile}) escapes subagentSessionsRoot (${canonicalRoot})`,
		);
	}
	if (targetNlink > 1) {
		throw new Error("resume-session-invalid: hardlinked resumeSessionFile is not allowed");
	}
	return canonicalFile;
}

/**
 * Open an existing persisted subagent session when `resumeSessionFile` is provided,
 * otherwise create a fresh persisted session in `childDir`.
 */
export async function openOrCreateChildSessionManager(input: {
	readonly canonicalCwd: string;
	readonly sessionsRoot: string;
	readonly childDir: string;
	readonly resumeSessionFile?: string;
}): Promise<SessionManager> {
	await mkdir(input.childDir, { recursive: true });
	const requested = input.resumeSessionFile?.trim();
	if (!requested) {
		return SessionManager.create(input.canonicalCwd, input.childDir);
	}
	const resolvedFile = resolveResumeSessionFile(requested, input.sessionsRoot);
	return SessionManager.open(resolvedFile, input.childDir, input.canonicalCwd);
}
