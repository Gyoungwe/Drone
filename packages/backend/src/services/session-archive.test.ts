import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	ARCHIVE_ERROR_PENDING,
	ARCHIVE_ERROR_QUEUED,
	ARCHIVE_ERROR_RUNNING,
	resolveArchiveFilePath,
	type SessionArchiveGuardState,
	SessionArchiveService,
} from "./session-archive";

const tempDirs: string[] = [];

function makeAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-archive-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

const IDLE_STATE: SessionArchiveGuardState = {
	streaming: false,
	compacting: false,
	queuedCount: 0,
	pendingApprovalCount: 0,
	pendingAskCount: 0,
};

describe("SessionArchiveService", () => {
	it("persists archived IDs exclusively under <agentDir>/drone/archived-sessions.json with 0600 permissions", () => {
		const agentDir = makeAgentDir();
		const expectedPath = resolveArchiveFilePath(agentDir);
		expect(expectedPath).toBe(join(agentDir, "drone", "archived-sessions.json"));
		expect(expectedPath).not.toContain("/sessions/");

		const service = new SessionArchiveService({ agentDir, getGuardState: () => IDLE_STATE });
		service.archiveSession("sess-1");
		service.archiveSession("sess-2");
		expect(service.isArchived("sess-1")).toBe(true);
		expect(service.listArchivedSessionIds()).toEqual(["sess-1", "sess-2"]);

		const mode = statSync(expectedPath).mode & 0o777;
		if (process.platform !== "win32") expect(mode).toBe(0o600);
		expect(JSON.parse(readFileSync(expectedPath, "utf8"))).toEqual({
			version: 1,
			archivedIds: ["sess-1", "sess-2"],
		});

		service.unarchiveSession("sess-1");
		expect(service.isArchived("sess-1")).toBe(false);
		expect(service.listArchivedSessionIds()).toEqual(["sess-2"]);

		// Fresh instance reads persisted state back
		const reloaded = new SessionArchiveService({ agentDir });
		expect(reloaded.listArchivedSessionIds()).toEqual(["sess-2"]);
	});

	it("refuses to archive running, compacting, queued, or pending-confirmation sessions (fail-closed)", () => {
		const agentDir = makeAgentDir();
		let state: SessionArchiveGuardState = { ...IDLE_STATE };
		const service = new SessionArchiveService({ agentDir, getGuardState: () => state });

		state = { ...IDLE_STATE, streaming: true };
		expect(() => service.archiveSession("s-run")).toThrow(ARCHIVE_ERROR_RUNNING);

		state = { ...IDLE_STATE, compacting: true };
		expect(() => service.archiveSession("s-cmp")).toThrow(ARCHIVE_ERROR_RUNNING);

		state = { ...IDLE_STATE, queuedCount: 2 };
		expect(() => service.archiveSession("s-q")).toThrow(ARCHIVE_ERROR_QUEUED);

		state = { ...IDLE_STATE, pendingApprovalCount: 1 };
		expect(() => service.archiveSession("s-app")).toThrow(ARCHIVE_ERROR_PENDING);

		state = { ...IDLE_STATE, pendingAskCount: 1 };
		expect(() => service.archiveSession("s-ask")).toThrow(ARCHIVE_ERROR_PENDING);

		expect(service.listArchivedSessionIds()).toEqual([]);
	});

	it("falls back safely when archived-sessions.json is corrupted", () => {
		const agentDir = makeAgentDir();
		const service = new SessionArchiveService({ agentDir });
		service.archiveSession("sess-ok");
		writeFileSync(service.storagePath, "{not-valid-json", "utf8");

		const reloaded = new SessionArchiveService({ agentDir });
		expect(reloaded.listArchivedSessionIds()).toEqual([]);
	});
});
