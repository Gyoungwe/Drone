import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createProjectRoster } from "../../project/project-roster";
import type { NshHostContext, RpcHandler, WorkspaceEntry } from "../types";
import { createWorkspaceHandlers, writeChecked } from "./workspace";

function invoke(handlers: Record<string, RpcHandler>, name: string, ...args: unknown[]) {
	const fn = handlers[name];
	if (!fn) throw new Error(`Missing handler: ${name}`);
	return fn(...args);
}

function makeTrust(
	trustedPaths: ReadonlySet<string>,
): NonNullable<NshHostContext["backend"]["projectTrust"]> {
	return {
		read: (cwd: string) => ({
			trusted: trustedPaths.has(cwd),
			decision: trustedPaths.has(cwd),
			source: "store",
			hasProjectResources: false,
		}),
	} as unknown as NonNullable<NshHostContext["backend"]["projectTrust"]>;
}

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

it("allows read-only workspace.listFiles/readFile on persisted trusted project after restart without mutating workspaceRoots (P2-6)", async () => {
	const [root, otherDir, projectDir] = await Promise.all([
		makeTempDir("ws-reload-"),
		makeTempDir("ws-other-"),
		makeTempDir("ws-proj-"),
	]);
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(projectDir, "expression.csv"), "gene,log2fc\nPGC1A,2.47\n");

	const roster = createProjectRoster({ agentDir, listSessionCwds: async () => [] });
	await roster.add(projectDir);

	const ctx: NshHostContext = {
		backend: { projectTrust: makeTrust(new Set([projectDir])) },
		agentDir,
		defaultCwd: otherDir,
		workspaceRoots: new Set([otherDir]),
		emitEvent: () => undefined,
	};
	const handlers = createWorkspaceHandlers(ctx);

	const entries = (await invoke(handlers, "workspace.listFiles", projectDir)) as WorkspaceEntry[];
	expect(entries).toMatchObject([{ name: "expression.csv", path: "expression.csv", kind: "file" }]);
	expect(ctx.workspaceRoots.has(projectDir)).toBe(false);

	const csv = await invoke(handlers, "workspace.readFile", join(projectDir, "expression.csv"));
	expect(csv).toBe("gene,log2fc\nPGC1A,2.47\n");

	await expect(
		invoke(handlers, "workspace.writeFile", join(projectDir, "new.txt"), "blocked"),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
	await expect(
		invoke(handlers, "workspace.diff", join(projectDir, "expression.csv"), "edited"),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
});

it("blocks untrusted, unpersisted, archived, and protected roots fail-closed (P2-6)", async () => {
	const [root, otherDir, untrustedProj, unpersistedDir, archivedProj] = await Promise.all([
		makeTempDir("ws-guard-"),
		makeTempDir("ws-other-g-"),
		makeTempDir("ws-untrusted-g-"),
		makeTempDir("ws-unpersisted-g-"),
		makeTempDir("ws-archived-g-"),
	]);
	const agentDir = join(root, "agent");
	await mkdir(join(agentDir, "drone", "nsh"), { recursive: true });
	await writeFile(join(archivedProj, "old.csv"), "a,b\n1,2\n");
	const [homeReal, tmpReal] = await Promise.all([realpath(homedir()), realpath(tmpdir())]);

	const roster = createProjectRoster({ agentDir, listSessionCwds: async () => [] });
	for (const p of [untrustedProj, homeReal, tmpReal, archivedProj]) await roster.add(p);
	await writeFile(
		join(agentDir, "drone", "nsh", "projects.json"),
		JSON.stringify([{ id: "arch-1", name: "Archived", cwd: archivedProj, archived: true, trusted: true }]),
	);

	const handlers = createWorkspaceHandlers({
		backend: { projectTrust: makeTrust(new Set([unpersistedDir, homeReal, tmpReal, archivedProj])) },
		agentDir,
		defaultCwd: otherDir,
		workspaceRoots: new Set([otherDir]),
		emitEvent: () => undefined,
	});

	for (const dir of [untrustedProj, archivedProj, unpersistedDir, homeReal, tmpReal]) {
		await expect(invoke(handlers, "workspace.listFiles", dir)).rejects.toMatchObject({
			code: "PATH_OUTSIDE_WORKSPACE",
		});
	}
	await expect(invoke(handlers, "workspace.readFile", join(archivedProj, "old.csv"))).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	if (process.platform !== "win32") {
		await expect(invoke(handlers, "workspace.listFiles", "/etc")).rejects.toMatchObject({
			code: "PATH_OUTSIDE_WORKSPACE",
		});
	}
});

it("blocks symlink-swapped persisted roots even with implicit target trust and internal symlink escapes (P2-6)", async () => {
	const [root, otherDir, trustedProj, outsideDir] = await Promise.all([
		makeTempDir("ws-sym-"),
		makeTempDir("ws-other-s-"),
		makeTempDir("ws-trusted-s-"),
		makeTempDir("ws-outside-s-"),
	]);
	const agentDir = join(root, "agent");
	const swappedProj = join(root, "swapped-proj");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(swappedProj, { recursive: true })]);
	await writeFile(join(outsideDir, "secret.txt"), "top-secret");
	const dirLinkType = process.platform === "win32" ? "junction" : undefined;
	await symlink(outsideDir, join(trustedProj, "escape-link"), dirLinkType);

	const roster = createProjectRoster({ agentDir, listSessionCwds: async () => [] });
	for (const p of [trustedProj, swappedProj]) await roster.add(p);
	await rm(swappedProj, { recursive: true, force: true });
	await symlink(outsideDir, swappedProj, dirLinkType);

	// outsideDir is also trusted here (matching real readProjectTrust implicit fallback when a dir has no .pi/).
	const handlers = createWorkspaceHandlers({
		backend: { projectTrust: makeTrust(new Set([trustedProj, swappedProj, outsideDir])) },
		agentDir,
		defaultCwd: otherDir,
		workspaceRoots: new Set([otherDir]),
		emitEvent: () => undefined,
	});

	await expect(invoke(handlers, "workspace.listFiles", swappedProj)).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	await expect(invoke(handlers, "workspace.readFile", join(outsideDir, "secret.txt"))).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	await expect(invoke(handlers, "workspace.listFiles", trustedProj, "escape-link")).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	await expect(invoke(handlers, "workspace.listFiles", trustedProj, join("..", ".."))).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	await expect(
		invoke(handlers, "workspace.readFile", join(trustedProj, "..", "..", "secret.txt")),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
	await expect(
		invoke(handlers, "workspace.readFile", join(trustedProj, "escape-link", "secret.txt")),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
});

it("fails closed when drone-projects.json or projects.json is non-array, malformed, oversized, or symlinked (P2-6)", async () => {
	const [root, otherDir, projDir] = await Promise.all([
		makeTempDir("ws-tamper-"),
		makeTempDir("ws-other-t-"),
		makeTempDir("ws-proj-t-"),
	]);
	const agentDir = join(root, "agent");
	const droneSub = join(agentDir, "drone");
	const nshSub = join(droneSub, "nsh");
	await mkdir(nshSub, { recursive: true });
	await writeFile(join(projDir, "data.txt"), "ok");

	const handlers = createWorkspaceHandlers({
		backend: { projectTrust: makeTrust(new Set([projDir])) },
		agentDir,
		defaultCwd: otherDir,
		workspaceRoots: new Set([otherDir]),
		emitEvent: () => undefined,
	});

	const projectsJson = join(nshSub, "projects.json");
	const rosterJson = join(droneSub, "drone-projects.json");

	// Non-array projects.json (object / null) must fail closed with PATH_OUTSIDE_WORKSPACE, never TypeError.
	for (const bad of ["{}", "null", "123", "{not-json", " ".repeat(1024 * 1024 + 16)]) {
		await writeFile(projectsJson, bad);
		await expect(invoke(handlers, "workspace.listFiles", projDir)).rejects.toMatchObject({
			code: "PATH_OUTSIDE_WORKSPACE",
		});
	}
	await rm(projectsJson, { force: true });

	// Malformed, non-array, or oversized drone-projects.json must fail closed.
	for (const bad of ["{}", '{"v":1,"projects":"bad"}', "{not-json", " ".repeat(1024 * 1024 + 16)]) {
		await writeFile(rosterJson, bad);
		await expect(invoke(handlers, "workspace.listFiles", projDir)).rejects.toMatchObject({
			code: "PATH_OUTSIDE_WORKSPACE",
		});
	}

	// Symlinked `<agentDir>/drone` directory must not be followed to load drone-projects.json.
	const fakeDrone = join(root, "fake-drone");
	await mkdir(fakeDrone, { recursive: true });
	await writeFile(join(fakeDrone, "drone-projects.json"), JSON.stringify({ v: 1, projects: [projDir] }));
	await rm(droneSub, { recursive: true, force: true });
	await symlink(fakeDrone, droneSub, process.platform === "win32" ? "junction" : undefined);
	await expect(invoke(handlers, "workspace.listFiles", projDir)).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
});

it("serializes concurrent writeChecked calls to the same file without verification errors", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-ws-concurrent-")));
	try {
		const target = join(root, "notes.md");
		const payloads = Array.from({ length: 20 }, (_, i) => `# Revision ${i}\nPayload-${i}\n`);
		await Promise.all(payloads.map((content) => writeChecked(target, content, [root])));
		const finalContent = await readFile(target, "utf8");
		expect(payloads).toContain(finalContent);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it("releases the per-file queue after a failed write", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-ws-queue-")));
	try {
		const target = join(root, "notes.md");
		await expect(writeChecked(join(root, "..", "outside-notes.md"), "bad", [root])).rejects.toThrow();
		await mkdir(target);
		await expect(writeChecked(target, "blocked-by-dir", [root])).rejects.toThrow();
		await rm(target, { recursive: true });
		await writeChecked(target, "good", [root]);
		expect(await readFile(target, "utf8")).toBe("good");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
