import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	assertDeletableSessionFile,
	moveSessionToProject,
	type SessionMoveDeps,
} from "../src/services/session-move";

/** 每个用例的临时目录（beforeEach 重建） */
const dirs = { root: "", a: "", b: "" };

/** 在 dirs.a 建一个已落盘的会话（user + assistant + 标题），返回文件与 id */
function makeSession(): { file: string; id: string } {
	const sm = SessionManager.create(dirs.a, join(dirs.root, "sessions-a"));
	sm.appendMessage({ role: "user", content: "比较 scVI 与 Harmony", timestamp: 1 } satisfies Message);
	sm.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "好的" }],
		api: "anthropic",
		provider: "anthropic",
		model: "claude",
		timestamp: 2,
	} as unknown as Message);
	sm.appendSessionInfo("批次整合对比");
	const file = sm.getSessionFile();
	if (!file) throw new Error("session not persisted");
	return { file, id: sm.getSessionId() };
}

function deps(over: Partial<SessionMoveDeps> = {}): SessionMoveDeps {
	return {
		busy: () => undefined,
		forkToCwd: (file, cwd) => {
			const out = SessionManager.forkFrom(file, cwd, join(dirs.root, "sessions-b")).getSessionFile();
			if (!out) throw new Error("no fork file");
			return out;
		},
		deleteSession: async (_id, file) => unlink(file),
		log: { info: () => undefined },
		...over,
	};
}

const lines = (file: string) =>
	readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);

beforeEach(() => {
	dirs.root = mkdtempSync(join(tmpdir(), "drone-move-"));
	dirs.a = join(dirs.root, "a");
	dirs.b = join(dirs.root, "b");
	mkdirSync(dirs.a);
	mkdirSync(dirs.b);
});
afterEach(() => rmSync(dirs.root, { recursive: true, force: true }));

describe("moveSessionToProject", () => {
	it("moves the full history and title into the target project and deletes the original", async () => {
		const { file, id } = makeSession();
		const result = await moveSessionToProject(deps(), {
			sessionId: id,
			sessionFile: file,
			targetCwd: dirs.b,
		});

		expect(existsSync(file)).toBe(false);
		const moved = lines(result.sessionFile);
		expect(moved[0]).toMatchObject({ type: "session", cwd: dirs.b });
		expect(moved.filter((e) => e.type === "message")).toHaveLength(2);
		expect(moved.some((e) => e.type === "session_info" && e.name === "批次整合对比")).toBe(true);
	});

	it("rejects a missing target folder, the same project, and a running session without touching files", async () => {
		const { file, id } = makeSession();
		await expect(
			moveSessionToProject(deps(), { sessionId: id, sessionFile: file, targetCwd: join(dirs.root, "nope") }),
		).rejects.toThrow(/does not exist/);
		await expect(
			moveSessionToProject(deps(), { sessionId: id, sessionFile: file, targetCwd: dirs.a }),
		).rejects.toThrow(/already in this project/);
		await expect(
			moveSessionToProject(deps({ busy: () => true }), {
				sessionId: id,
				sessionFile: file,
				targetCwd: dirs.b,
			}),
		).rejects.toThrow(/running/);
		expect(existsSync(file)).toBe(true);
		expect(existsSync(join(dirs.root, "sessions-b"))).toBe(false);
	});

	it("removes the copy and keeps the original when deleting the original fails", async () => {
		const { file, id } = makeSession();
		const forkToCwd = vi.fn(deps().forkToCwd);
		const failing = deps({
			forkToCwd,
			deleteSession: async () => {
				throw new Error("disk busy");
			},
		});

		await expect(
			moveSessionToProject(failing, { sessionId: id, sessionFile: file, targetCwd: dirs.b }),
		).rejects.toThrow("disk busy");
		expect(existsSync(file)).toBe(true);
		expect(existsSync(forkToCwd.mock.results[0]?.value as string)).toBe(false);
	});

	it("removes the copy when its header does not point at the target (read-back check)", async () => {
		const { file, id } = makeSession();
		const wrongPlace = deps({
			forkToCwd: (source) => {
				const out = SessionManager.forkFrom(source, dirs.a, join(dirs.root, "sessions-b")).getSessionFile();
				if (!out) throw new Error("no fork file");
				return out;
			},
		});
		await expect(
			moveSessionToProject(wrongPlace, { sessionId: id, sessionFile: file, targetCwd: dirs.b }),
		).rejects.toThrow(/did not land/);
		expect(existsSync(file)).toBe(true);
	});
});

describe("moveSessionToProject: trust and source path boundaries", () => {
	it("refuses moving a session into an untrusted target project without touching files", async () => {
		const { file, id } = makeSession();
		const forkToCwd = vi.fn(deps().forkToCwd);
		await expect(
			moveSessionToProject(deps({ forkToCwd, isProjectTrusted: () => false }), {
				sessionId: id,
				sessionFile: file,
				targetCwd: dirs.b,
			}),
		).rejects.toThrow(/not trusted/iu);
		expect(forkToCwd).not.toHaveBeenCalled();
		expect(existsSync(file)).toBe(true);
	});

	it("refuses moving a file outside the allowed sessions root", async () => {
		const { file, id } = makeSession();
		const otherRoot = join(dirs.root, "only-here");
		mkdirSync(otherRoot);
		const forkToCwd = vi.fn(deps().forkToCwd);
		await expect(
			moveSessionToProject(deps({ forkToCwd, sessionsRoot: otherRoot }), {
				sessionId: id,
				sessionFile: file,
				targetCwd: dirs.b,
			}),
		).rejects.toThrow(/outside|session file/iu);
		expect(forkToCwd).not.toHaveBeenCalled();
		expect(existsSync(file)).toBe(true);
	});
});

describe("moveSessionToProject: rollback", () => {
	it("keeps the moved copy when the delete removed the original and then failed (no session lost)", async () => {
		const { file, id } = makeSession();
		const forkToCwd = vi.fn(deps().forkToCwd);
		const halfDone = deps({
			forkToCwd,
			deleteSession: async (_id, source) => {
				await unlink(source);
				throw new Error("trace cleanup failed");
			},
		});
		await expect(
			moveSessionToProject(halfDone, { sessionId: id, sessionFile: file, targetCwd: dirs.b }),
		).rejects.toThrow("trace cleanup failed");
		expect(existsSync(file)).toBe(false);
		expect(existsSync(forkToCwd.mock.results[0]?.value as string)).toBe(true);
	});

	it("assertDeletableSessionFile blocks arbitrary files outside sessions root and symlinks", async () => {
		const { file } = makeSession();
		const sessionsRoot = join(dirs.root, "sessions-a");
		const outside = join(dirs.root, "id_rsa");
		writeFileSync(outside, "secret");
		await expect(assertDeletableSessionFile(file, [sessionsRoot])).resolves.toBeUndefined();
		await expect(assertDeletableSessionFile(outside, [sessionsRoot])).rejects.toThrow(/outside/iu);
		const link = join(sessionsRoot, "escape.jsonl");
		try {
			symlinkSync(outside, link);
		} catch (error) {
			if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return;
			throw error;
		}
		await expect(assertDeletableSessionFile(link, [sessionsRoot])).rejects.toThrow(/regular file/iu);
	});
});
