import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openOrCreateChildSessionManager, resolveResumeSessionFile } from "./resume-session";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

describe("resume-session (P0-B)", () => {
	it("resolves a valid session file inside subagentSessionsRoot and reopens it via SessionManager.open", async () => {
		const agentDir = makeTempDir("drone-resume-agent-");
		const projectDir = makeTempDir("drone-resume-proj-");
		const sessionsRoot = join(agentDir, "sessions-subagents");
		const childDir = join(sessionsRoot, "proj");
		mkdirSync(childDir, { recursive: true });

		const initial = await openOrCreateChildSessionManager({
			canonicalCwd: realpathSync(projectDir),
			sessionsRoot,
			childDir,
		});
		const sessionId = initial.getSessionId();
		const sessionFile = initial.getSessionFile();
		expect(sessionFile).toBeTruthy();
		if (!sessionFile) throw new Error("expected persisted sessionFile");
		// Flush a header entry so the file exists on disk for SessionManager.open.
		writeFileSync(
			sessionFile,
			`${JSON.stringify({
				type: "session",
				version: 3,
				id: sessionId,
				timestamp: new Date().toISOString(),
				cwd: realpathSync(projectDir),
			})}\n`,
		);

		expect(resolveResumeSessionFile(sessionFile, sessionsRoot)).toBe(realpathSync(sessionFile));

		const reopened = await openOrCreateChildSessionManager({
			canonicalCwd: realpathSync(projectDir),
			sessionsRoot,
			childDir,
			resumeSessionFile: sessionFile,
		});
		expect(reopened.getSessionId()).toBe(sessionId);
		expect(reopened.getSessionFile()).toBe(realpathSync(sessionFile));
	});

	it("rejects resumeSessionFile escaping subagentSessionsRoot via traversal or symlink", () => {
		const agentDir = makeTempDir("drone-resume-escape-");
		const outsideDir = makeTempDir("drone-resume-outside-");
		const sessionsRoot = join(agentDir, "sessions-subagents");
		mkdirSync(sessionsRoot, { recursive: true });

		const outsideFile = join(outsideDir, "other.jsonl");
		writeFileSync(outsideFile, "{}\n");
		const escapeLink = join(sessionsRoot, "escape.jsonl");
		symlinkSync(outsideFile, escapeLink, "file");

		expect(() => resolveResumeSessionFile(outsideFile, sessionsRoot)).toThrow(/resume-session-outside-root/);
		expect(() => resolveResumeSessionFile(escapeLink, sessionsRoot)).toThrow(/resume-session-symlink/);
		expect(() => resolveResumeSessionFile("relative/file.jsonl", sessionsRoot)).toThrow(
			/resume-session-invalid/,
		);
		expect(() => resolveResumeSessionFile(join(sessionsRoot, "..", "outside.jsonl"), sessionsRoot)).toThrow(
			/resume-session-(?:invalid|outside-root)/,
		);
	});
});
