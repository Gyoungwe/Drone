import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createProjectRoster } from "../../project/project-roster";
import type { NshHostContext, RpcHandler, WorkspaceEntry } from "../types";
import { createWorkspaceHandlers } from "./workspace";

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

it("allows read-only workspace.listFiles/readFile on persisted trusted project after restart without mutating workspaceRoots (P2-6)", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "ws-reload-")));
	const otherDir = await realpath(await mkdtemp(join(tmpdir(), "ws-other-")));
	const projectDir = await realpath(await mkdtemp(join(tmpdir(), "ws-proj-")));
	onTestFinished(async () => {
		await Promise.all([
			rm(root, { recursive: true, force: true }),
			rm(otherDir, { recursive: true, force: true }),
			rm(projectDir, { recursive: true, force: true }),
		]);
	});
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(projectDir, "expression.csv"), "gene,log2fc\nPGC1A,2.47\n");

	// Persist project in roster as if registered before restart.
	const roster = createProjectRoster({ agentDir, listSessionCwds: async () => [] });
	await roster.add(projectDir);

	// Fresh restarted context: workspaceRoots only contains otherDir, NOT projectDir.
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

	// Write access remains strictly confined to ctx.workspaceRoots.
	await expect(
		invoke(handlers, "workspace.writeFile", join(projectDir, "new.txt"), "blocked"),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
});

it("blocks untrusted, unpersisted, protected, and symlink-escaping paths fail-closed (P2-6)", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "ws-guard-")));
	const otherDir = await realpath(await mkdtemp(join(tmpdir(), "ws-other-g-")));
	const trustedProj = await realpath(await mkdtemp(join(tmpdir(), "ws-trusted-g-")));
	const untrustedProj = await realpath(await mkdtemp(join(tmpdir(), "ws-untrusted-g-")));
	const unpersistedDir = await realpath(await mkdtemp(join(tmpdir(), "ws-unpersisted-g-")));
	const outsideDir = await realpath(await mkdtemp(join(tmpdir(), "ws-outside-g-")));
	onTestFinished(async () => {
		await Promise.all([
			rm(root, { recursive: true, force: true }),
			rm(otherDir, { recursive: true, force: true }),
			rm(trustedProj, { recursive: true, force: true }),
			rm(untrustedProj, { recursive: true, force: true }),
			rm(unpersistedDir, { recursive: true, force: true }),
			rm(outsideDir, { recursive: true, force: true }),
		]);
	});
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(outsideDir, "secret.txt"), "top-secret");
	await symlink(outsideDir, join(trustedProj, "escape-link"));

	const homeReal = await realpath(homedir());
	const tmpReal = await realpath(tmpdir());
	const swappedProj = join(root, "swapped-proj");
	await mkdir(swappedProj, { recursive: true });

	const roster = createProjectRoster({ agentDir, listSessionCwds: async () => [] });
	for (const p of [trustedProj, untrustedProj, homeReal, tmpReal, swappedProj]) {
		await roster.add(p);
	}
	// Simulate post-persist TOCTOU symlink swap of a trusted project root to outsideDir.
	await rm(swappedProj, { recursive: true, force: true });
	await symlink(outsideDir, swappedProj);

	const ctx: NshHostContext = {
		backend: {
			projectTrust: makeTrust(new Set([trustedProj, unpersistedDir, homeReal, tmpReal, swappedProj])),
		},
		agentDir,
		defaultCwd: otherDir,
		workspaceRoots: new Set([otherDir]),
		emitEvent: () => undefined,
	};
	const handlers = createWorkspaceHandlers(ctx);

	// Untrusted persisted project
	await expect(invoke(handlers, "workspace.listFiles", untrustedProj)).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	// Unpersisted directory (even if trusted)
	await expect(invoke(handlers, "workspace.listFiles", unpersistedDir)).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	// Protected roots (home, tmpdir, /etc)
	await expect(invoke(handlers, "workspace.listFiles", homeReal)).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	await expect(invoke(handlers, "workspace.listFiles", tmpReal)).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	if (process.platform !== "win32") {
		await expect(invoke(handlers, "workspace.listFiles", "/etc")).rejects.toMatchObject({
			code: "PATH_OUTSIDE_WORKSPACE",
		});
	}
	// Symlink-swapped persisted root & symlink escape inside trusted project
	await expect(invoke(handlers, "workspace.listFiles", swappedProj)).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	await expect(invoke(handlers, "workspace.listFiles", trustedProj, "escape-link")).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	await expect(
		invoke(handlers, "workspace.readFile", join(trustedProj, "escape-link", "secret.txt")),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
});
