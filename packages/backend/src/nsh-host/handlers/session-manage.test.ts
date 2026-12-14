import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMeta } from "@drone/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import type { NshHostContext } from "../types";
import { createSessionHandlers } from "./sessions";

async function setupSessionFiles() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "sess-manage-")));
	const agentDir = join(root, "agent");
	const projectA = join(root, "proj-a");
	const projectB = join(root, "proj-b");
	await Promise.all([
		mkdir(agentDir, { recursive: true }),
		mkdir(projectA, { recursive: true }),
		mkdir(projectB, { recursive: true }),
	]);
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const offlineFile = join(root, "offline.jsonl");
	const movedFile = join(root, "moved.jsonl");
	await writeFile(offlineFile, `${JSON.stringify({ type: "session", id: "sess-offline", cwd: projectA })}\n`);
	await writeFile(movedFile, `${JSON.stringify({ type: "session", id: "sess-forked", cwd: projectB })}\n`);
	const persisted: SessionMeta[] = [
		{
			sessionId: "sess-live",
			sessionFile: join(root, "live.jsonl"),
			cwd: projectA,
			name: "Old Live",
			createdAt: 1,
			modifiedAt: 2,
			messageCount: 1,
			active: true,
		},
		{
			sessionId: "sess-offline",
			sessionFile: offlineFile,
			cwd: projectA,
			name: "Old Offline",
			createdAt: 1,
			modifiedAt: 2,
			messageCount: 1,
			active: false,
		},
		{
			sessionId: "sess-ro",
			sessionFile: join(root, "ro.jsonl"),
			cwd: projectA,
			name: "Read Only",
			createdAt: 1,
			modifiedAt: 2,
			messageCount: 1,
			active: false,
			readOnly: true,
		},
	];
	return { agentDir, projectA, projectB, offlineFile, movedFile, persisted };
}

async function makeSessionFixture(options?: { withSessionEngine?: boolean }) {
	const { agentDir, projectA, projectB, offlineFile, movedFile, persisted } = await setupSessionFiles();

	const setSessionName = vi.fn(async (id: string, name: string) => {
		const target = persisted.find((m) => m.sessionId === id);
		if (target) target.name = name;
	});
	const openSession = vi.fn(async (filePath: string) => {
		const target = persisted.find((m) => m.sessionFile === filePath);
		if (!target) throw new Error("missing");
		return target;
	});
	const deleteSession = vi.fn(async (id: string) => {
		const idx = persisted.findIndex((m) => m.sessionId === id);
		if (idx >= 0) persisted.splice(idx, 1);
	});
	const moveSessionToProject = vi.fn(async (_id: string, _file: string, targetCwd: string) => {
		return { sessionFile: movedFile, cwd: targetCwd };
	});
	const appendSessionInfo = vi.fn((name: string) => {
		const target = persisted.find((m) => m.sessionId === "sess-offline");
		if (target) target.name = name;
		return "entry-1";
	});
	const openManager = vi.fn(() => ({ appendSessionInfo }));

	const sessionsMock = {
		listAllSessions: vi.fn(async () => [...persisted]),
		listActiveSessionRuntime: vi.fn(() => [{ sessionId: "sess-live", streaming: false, compacting: false }]),
		listArchivedSessionIds: vi.fn(async () => []),
		setSessionName,
		openSession,
		deleteSession,
		moveSessionToProject,
	};

	const ctx: NshHostContext = {
		backend: {
			sessions: sessionsMock as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
			...(options?.withSessionEngine
				? {
						sessionEngine: { openManager } as unknown as NonNullable<
							NshHostContext["backend"]["sessionEngine"]
						>,
					}
				: {}),
		},
		agentDir,
		defaultCwd: projectA,
		workspaceRoots: new Set([projectA, projectB]),
		emitEvent: () => undefined,
	};

	const handlers = createSessionHandlers(ctx);
	return {
		ctx,
		handlers,
		agentDir,
		projectA,
		projectB,
		offlineFile,
		setSessionName,
		openSession,
		deleteSession,
		moveSessionToProject,
		openManager,
		appendSessionInfo,
	};
}

it("renames live sessions and offline sessions via sessionEngine.openManager", async () => {
	const { handlers, setSessionName, openManager, appendSessionInfo, offlineFile } = await makeSessionFixture({
		withSessionEngine: true,
	});
	const rename = handlers["sessions.rename"];
	if (!rename) throw new Error("Missing sessions.rename");

	await expect(rename("sess-live", "  New Live Title \n")).resolves.toEqual({
		sessionId: "sess-live",
		title: "New Live Title",
	});
	expect(setSessionName).toHaveBeenCalledWith("sess-live", "New Live Title");

	await expect(rename("sess-offline", "Persisted Offline Name")).resolves.toEqual({
		sessionId: "sess-offline",
		title: "Persisted Offline Name",
	});
	expect(openManager).toHaveBeenCalledWith(offlineFile);
	expect(appendSessionInfo).toHaveBeenCalledWith("Persisted Offline Name");
});

it("falls back to openSession + setSessionName for offline rename when sessionEngine is absent", async () => {
	const { handlers, openSession, setSessionName, offlineFile } = await makeSessionFixture({
		withSessionEngine: false,
	});
	const rename = handlers["sessions.rename"];
	if (!rename) throw new Error("Missing sessions.rename");

	await expect(rename("sess-offline", "Fallback Rename")).resolves.toEqual({
		sessionId: "sess-offline",
		title: "Fallback Rename",
	});
	expect(openSession).toHaveBeenCalledWith(offlineFile);
	expect(setSessionName).toHaveBeenCalledWith("sess-offline", "Fallback Rename");

	await expect(rename("sess-live", "   ")).rejects.toMatchObject({ code: "INVALID_ARGS" });
	await expect(rename("sess-live", "x".repeat(121))).rejects.toMatchObject({ code: "INVALID_ARGS" });
	await expect(rename("sess-ro", "Nope")).rejects.toMatchObject({ code: "SESSION_READ_ONLY" });
	await expect(rename("sess-missing", "Nope")).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("deletes writable sessions and rejects read-only or missing sessions", async () => {
	const { handlers, deleteSession, offlineFile } = await makeSessionFixture();
	const del = handlers["sessions.delete"];
	if (!del) throw new Error("Missing sessions.delete");

	await expect(del("sess-offline")).resolves.toEqual({ deleted: true, sessionId: "sess-offline" });
	expect(deleteSession).toHaveBeenCalledWith("sess-offline", offlineFile);
	await expect(del("sess-ro")).rejects.toMatchObject({ code: "SESSION_READ_ONLY" });
	await expect(del("sess-missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("moves sessions to authorized projects, returns forked sessionId, and blocks private/read-only targets", async () => {
	const { ctx, handlers, moveSessionToProject, agentDir, projectB, offlineFile } = await makeSessionFixture();
	const move = handlers["sessions.moveToProject"];
	if (!move) throw new Error("Missing sessions.moveToProject");

	await expect(move("sess-offline", projectB)).resolves.toEqual({
		sessionId: "sess-forked",
		cwd: projectB,
	});
	expect(moveSessionToProject).toHaveBeenCalledWith("sess-offline", offlineFile, projectB);
	await expect(move("sess-offline", agentDir)).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
	ctx.workspaceRoots.add(agentDir);
	await expect(move("sess-offline", agentDir)).rejects.toMatchObject({ code: "PRIVATE_PATH" });
	await expect(move("sess-ro", projectB)).rejects.toMatchObject({ code: "SESSION_READ_ONLY" });
});
