import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { NshHostContext, RpcHandler } from "../types";
import { createKnowledgeHandlers, restoreVault } from "./knowledge";

function invoke(handlers: Record<string, RpcHandler>, name: string, ...args: unknown[]) {
	const fn = handlers[name];
	if (!fn) throw new Error(`Missing handler: ${name}`);
	return fn(...args);
}

it("reloads a persisted external vault across restart without mutating global workspaceRoots (P1-2)", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "kb-reload-")));
	const externalVault = await realpath(await mkdtemp(join(tmpdir(), "kb-ext-reload-")));
	const otherDir = await realpath(await mkdtemp(join(tmpdir(), "kb-other-")));
	onTestFinished(async () => {
		await Promise.all([
			rm(root, { recursive: true, force: true }),
			rm(externalVault, { recursive: true, force: true }),
			rm(otherDir, { recursive: true, force: true }),
		]);
	});
	const agentDir = join(root, "agent");
	const defaultCwd = join(root, "workspace");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(defaultCwd, { recursive: true })]);
	await writeFile(join(externalVault, "welcome.md"), "# External Note\n\nPersisted.\n");

	// Session 1: user picks and binds externalVault.
	const ctx1: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd,
		workspaceRoots: new Set([defaultCwd]),
		emitEvent: () => undefined,
	};
	const handlers1 = createKnowledgeHandlers(ctx1, async () => externalVault);
	expect(await invoke(handlers1, "knowledge.pickVaultFolder")).toBe(externalVault);
	await invoke(handlers1, "knowledge.bindVault", { name: "Obsidian", path: externalVault });

	// Session 2 (restart): fresh ctx whose workspaceRoots does NOT contain externalVault.
	const activateVault = vi.fn(async () => undefined);
	const act = vi.fn(async () => ({ id: "p-1", revision: 1, counts: { links: 0 } }));
	const query = vi.fn(async (q: string) => (q === "binding" ? { vault: externalVault } : null));
	const ctx2: NshHostContext = {
		backend: {
			knowledgeRead: { query, act } as unknown as NonNullable<NshHostContext["backend"]["knowledgeRead"]>,
		},
		agentDir,
		defaultCwd,
		workspaceRoots: new Set([otherDir]),
		activateVault,
		emitEvent: () => undefined,
	};
	await restoreVault(ctx2);
	expect(activateVault).toHaveBeenCalledWith(externalVault);
	expect(ctx2.workspaceRoots.has(externalVault)).toBe(false);

	const handlers2 = createKnowledgeHandlers(ctx2);
	const vaults = (await invoke(handlers2, "knowledge.listVaults")) as Array<{
		path: string;
		noteCount: number;
	}>;
	expect(vaults).toMatchObject([{ path: externalVault, noteCount: 1 }]);
	const tree = (await invoke(handlers2, "knowledge.tree")) as Array<{ path: string }>;
	expect(tree.map((n) => n.path)).toEqual(["welcome.md"]);
	const note = (await invoke(handlers2, "knowledge.read", "welcome.md")) as {
		title: string;
		content: string;
	};
	expect(note.title).toBe("External Note");
	const tidy = await invoke(handlers2, "knowledge.runTidy", externalVault, { mode: "check-only" });
	expect(tidy).toMatchObject({ checkedFiles: 1, issuesFound: 0, mode: "check-only" });
});

it("fails closed when persisted vault registry is tampered to a protected root or symlink (P1-2)", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "kb-tamper-")));
	const realTarget = await realpath(await mkdtemp(join(tmpdir(), "kb-target-")));
	onTestFinished(async () => {
		await Promise.all([
			rm(root, { recursive: true, force: true }),
			rm(realTarget, { recursive: true, force: true }),
		]);
	});
	const agentDir = join(root, "agent");
	const defaultCwd = join(root, "workspace");
	const stateDir = join(agentDir, "drone", "nsh");
	await Promise.all([mkdir(stateDir, { recursive: true }), mkdir(defaultCwd, { recursive: true })]);
	const key = `vaults-${createHash("sha256").update(defaultCwd).digest("hex")}`;
	const statePath = join(stateDir, `${key}.json`);
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd,
		workspaceRoots: new Set([defaultCwd]),
		emitEvent: () => undefined,
	};
	const handlers = createKnowledgeHandlers(ctx);

	// Tamper to home directory (protected root)
	const homeReal = await realpath(homedir());
	await writeFile(statePath, JSON.stringify([{ id: homeReal, name: "Home", path: homeReal, active: true }]));
	await expect(invoke(handlers, "knowledge.listVaults")).rejects.toMatchObject({ code: "INVALID_PATH" });

	// Tamper to tmpdir (protected root)
	const tmpReal = await realpath(tmpdir());
	await writeFile(statePath, JSON.stringify([{ id: tmpReal, name: "Tmp", path: tmpReal, active: true }]));
	await expect(invoke(handlers, "knowledge.listVaults")).rejects.toMatchObject({ code: "INVALID_PATH" });

	// Tamper to symlink
	const symVault = join(root, "sym-vault");
	await symlink(realTarget, symVault, process.platform === "win32" ? "junction" : undefined);
	await writeFile(statePath, JSON.stringify([{ id: symVault, name: "Sym", path: symVault, active: true }]));
	await expect(invoke(handlers, "knowledge.listVaults")).rejects.toMatchObject({ code: "INVALID_PATH" });

	// Tamper to private agentDir
	await writeFile(statePath, JSON.stringify([{ id: agentDir, name: "Agent", path: agentDir, active: true }]));
	await expect(invoke(handlers, "knowledge.listVaults")).rejects.toMatchObject({ code: "PRIVATE_PATH" });

	// Tamper to relative path or regular file masquerading as vault directory
	const fakeFile = join(root, "not-a-dir.txt");
	await writeFile(fakeFile, "hello");
	for (const badPath of ["relative/vault", "../escape", fakeFile]) {
		await writeFile(statePath, JSON.stringify([{ id: "x", name: "Bad", path: badPath, active: true }]));
		await expect(invoke(handlers, "knowledge.listVaults")).rejects.toMatchObject({ code: "INVALID_PATH" });
	}

	// Tamper to non-object entry or non-array registry root
	for (const badPayload of ["[null]", "null", "{}", '{"length":1}']) {
		await writeFile(statePath, badPayload);
		await expect(invoke(handlers, "knowledge.listVaults")).rejects.toMatchObject({ code: "INVALID_PATH" });
	}
});
