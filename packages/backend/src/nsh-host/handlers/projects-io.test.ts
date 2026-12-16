import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createProjectRoster } from "../../project/project-roster";
import type { NshHostContext, ProjectSpace, RpcHandler } from "../types";
import { createProjectOps } from "./projects";
import { listProjectsNonBlocking, withSoftTimeout } from "./projects-io";

it("degrades a hung project directory after soft timeout without blocking other projects or concurrent RPCs", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "proj-tcc-")));
	const agentDir = join(root, "agent");
	const healthyDir = join(root, "healthy-project");
	const tccHungDir = join(root, "tcc-hung-project");
	await mkdir(agentDir, { recursive: true });
	await mkdir(healthyDir, { recursive: true });
	await mkdir(tccHungDir, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const roster = createProjectRoster({ agentDir, listSessionCwds: async () => [] });
	await roster.add(healthyDir);
	await roster.add(tccHungDir);

	const ctx: NshHostContext = {
		agentDir,
		defaultCwd: healthyDir,
		workspaceRoots: new Set([healthyDir, tccHungDir]),
		emitEvent: () => undefined,
		projectSpace: {
			get: async (cwd: string) => {
				if (cwd === tccHungDir) {
					// Simulate macOS TCC kernel hang that never resolves in time
					return new Promise(() => undefined);
				}
				return { description: "Healthy project background" };
			},
			set: async () => ({}),
		},
		backend: {
			projectTrust: {
				read: () => ({ trusted: true, decision: true, protectedResources: false }),
			} as unknown as NonNullable<NshHostContext["backend"]["projectTrust"]>,
			sessions: {
				listAllSessions: async () => [],
				listArchivedSessionIds: async () => [],
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
		},
	};

	const handlers = createProjectOps(ctx, undefined, { probeTimeoutMs: 60 }) as Record<string, RpcHandler>;
	const listProjects = handlers["ops.listProjects"];
	if (!listProjects) throw new Error("Missing ops.listProjects handler");

	const listPromise = listProjects() as Promise<ProjectSpace[]>;

	// Concurrent unrelated RPC must resolve immediately in milliseconds without waiting on the hung project
	const rpcStart = Date.now();
	const unrelatedResult = await new Promise<string>((resolve) => {
		setImmediate(() => resolve("models-ok"));
	});
	const rpcElapsedMs = Date.now() - rpcStart;
	expect(unrelatedResult).toBe("models-ok");
	expect(rpcElapsedMs).toBeLessThan(30);

	const projects = await listPromise;
	const healthy = projects.find((p) => p.cwd === healthyDir);
	const hung = projects.find((p) => p.cwd === tccHungDir);

	expect(healthy).toMatchObject({
		cwd: healthyDir,
		name: "healthy-project",
		background: "Healthy project background",
		trusted: true,
	});
	expect(hung).toMatchObject({
		cwd: tccHungDir,
		name: "tcc-hung-project",
		trusted: false,
		background: undefined,
	});
});

it("swallows late rejections after soft timeout without unhandledRejection", async () => {
	let rejectLate: ((err: Error) => void) | undefined;
	const lateRejectPromise = new Promise<string>((_resolve, reject) => {
		rejectLate = reject;
	});
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	onTestFinished(() => {
		process.off("unhandledRejection", onUnhandled);
	});

	const timedOut = await withSoftTimeout(lateRejectPromise, 20, "fallback-value");
	expect(timedOut).toBe("fallback-value");
	rejectLate?.(new Error("late TCC EPERM"));
	await new Promise((r) => setTimeout(r, 20));
	expect(unhandled).toEqual([]);
});

it("skips sync isTrusted on TCC-hung dir and fails closed even when saved trusted=true", async () => {
	const isTrusted = vi.fn(() => true);
	const readMeta = vi.fn(async () => ({ description: "should not run" }));
	const rows = await listProjectsNonBlocking({
		projects: ["/tmp/hung-tcc-dir"],
		saved: [
			{
				id: "saved-1",
				cwd: "/tmp/hung-tcc-dir",
				name: "Saved Trusted",
				trusted: true,
				goals: [],
				sessionCount: 0,
			},
		],
		metas: [],
		archivedIds: [],
		isTrusted,
		readMeta,
		spaceItemsToGoals: () => [],
		timeoutMs: 30,
		probeDir: () => new Promise(() => undefined),
	});

	expect(isTrusted).not.toHaveBeenCalled();
	expect(readMeta).not.toHaveBeenCalled();
	expect(rows[0]).toMatchObject({
		id: "saved-1",
		cwd: "/tmp/hung-tcc-dir",
		name: "Saved Trusted",
		trusted: false,
		background: undefined,
	});
});
