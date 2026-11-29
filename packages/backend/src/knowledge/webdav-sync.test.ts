import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { KnowledgeCloudNote } from "@drone/shared";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeWebDavError } from "../services/webdav-transport";
import { type KnowledgeWebDavVault, syncCloudNotes } from "./webdav-sync";

const roots: string[] = [];
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

class SyntheticVaultConflictError extends Error {}

afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "drone-webdav-sync-"));
	roots.push(root);
	const vault = join(root, "Vault");
	await mkdir(vault, { recursive: true });
	const binding = { vaultId: "synthetic-vault-1", revision: 1, vault };
	const vaultOps: KnowledgeWebDavVault = {
		readBinding: async () => binding,
		readNote: async (vaultRoot, relativePath) => {
			const text = await readFile(join(vaultRoot, relativePath), "utf8");
			return { hash: hash(text), text };
		},
		containedFile: async (vaultRoot, relativePath) => {
			const target = resolve(vaultRoot, relativePath);
			if (!target.startsWith(resolve(vaultRoot))) throw new Error("Escapes vault");
			return target;
		},
		createFileOnly: async (target, content) => {
			await mkdir(dirname(target), { recursive: true });
			try {
				await writeFile(target, content, { flag: "wx" });
				return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
				throw error;
			}
		},
		replaceFile: async (target, content, options) => {
			if (options.expectedHash) {
				const current = await readFile(target, "utf8");
				if (hash(current) !== options.expectedHash) {
					throw new SyntheticVaultConflictError("hash mismatch");
				}
			}
			await writeFile(target, content, "utf8");
		},
		isConflict: (error: unknown) => error instanceof SyntheticVaultConflictError,
	};
	return { vault, binding, vaultOps };
}

describe("syncCloudNotes", () => {
	it("pushes only a missing note and reports the explicit boundary", async () => {
		const { vault, binding, vaultOps } = await fixture();
		await writeFile(join(vault, "Home.md"), "# local\n");
		const cloud = {
			read: async () => {
				throw new KnowledgeWebDavError("not_found", "missing");
			},
			write: async (input: { path: string; text: string }) => ({
				path: input.path,
				status: "created" as const,
				version: '"v1"',
				hash: "hash",
				message: null,
			}),
		};
		const result = await syncCloudNotes(
			cloud,
			{
				mode: "push",
				bindingRevision: binding.revision,
				paths: ["Home.md"],
				previews: [{ path: "Home.md", localHash: hash("# local\n"), remoteHash: null, remoteVersion: null }],
			},
			vaultOps,
		);
		expect(result.completed).toBe(true);
		expect(result.items[0]?.status).toBe("pushed");
		expect(result.warnings[0]).toContain("不代表整个知识库已同步");
	});

	it("keeps a divergent remote copy as a conflict", async () => {
		const { vault, binding, vaultOps } = await fixture();
		await writeFile(join(vault, "Home.md"), "# local\n");
		const remote: KnowledgeCloudNote = {
			path: "Home.md",
			text: "# remote\n",
			hash: "remote-hash",
			version: '"v2"',
			bytes: 9,
			lastModified: null,
		};
		const cloud = {
			read: async () => remote,
			write: async () => {
				throw new Error("must not write");
			},
		};
		const result = await syncCloudNotes(
			cloud,
			{
				mode: "push",
				bindingRevision: binding.revision,
				paths: ["Home.md"],
				previews: [
					{
						path: "Home.md",
						localHash: hash("# local\n"),
						remoteHash: remote.hash,
						remoteVersion: remote.version,
					},
				],
			},
			vaultOps,
		);
		expect(result.completed).toBe(false);
		expect(result.items[0]?.status).toBe("conflict");
	});

	it("requires a fresh strong remote version before resolving locally", async () => {
		const { vault, binding, vaultOps } = await fixture();
		await writeFile(join(vault, "Home.md"), "# local\n");
		const remote: KnowledgeCloudNote = {
			path: "Home.md",
			text: "# remote\n",
			hash: "remote-hash",
			version: '"v2"',
			bytes: 9,
			lastModified: null,
		};
		let written = false;
		const cloud = {
			read: async () => remote,
			write: async (input: { path: string; text: string; expectedVersion?: string }) => {
				written = input.expectedVersion === '"v2"' && input.text === "# local\n";
				return {
					path: input.path,
					status: "updated" as const,
					version: '"v3"',
					hash: "local-hash",
					message: null,
				};
			},
		};
		const result = await syncCloudNotes(
			cloud,
			{
				mode: "push",
				resolution: "local",
				bindingRevision: binding.revision,
				paths: ["Home.md"],
				previews: [
					{
						path: "Home.md",
						localHash: hash("# local\n"),
						remoteHash: remote.hash,
						remoteVersion: remote.version,
					},
				],
			},
			vaultOps,
		);
		expect(written).toBe(true);
		expect(result.items[0]?.status).toBe("pushed");
	});

	it("can explicitly replace a local conflict with the remote copy", async () => {
		const { vault, binding, vaultOps } = await fixture();
		await writeFile(join(vault, "Home.md"), "# local\n");
		const cloud = {
			read: async () =>
				({
					path: "Home.md",
					text: "# remote\n",
					hash: "remote-hash",
					version: '"v2"',
					bytes: 9,
					lastModified: null,
				}) satisfies KnowledgeCloudNote,
			write: async () => {
				throw new Error("must not write");
			},
		};
		const result = await syncCloudNotes(
			cloud,
			{
				mode: "pull",
				resolution: "remote",
				bindingRevision: binding.revision,
				paths: ["Home.md"],
				previews: [
					{
						path: "Home.md",
						localHash: hash("# local\n"),
						remoteHash: "remote-hash",
						remoteVersion: '"v2"',
					},
				],
			},
			vaultOps,
		);
		expect(result.items[0]?.status).toBe("pulled");
		expect(await readFile(join(vault, "Home.md"), "utf8")).toBe("# remote\n");
	});

	it("returns a conflict when the local note changed after its preview", async () => {
		const { vault, binding, vaultOps } = await fixture();
		await writeFile(join(vault, "Home.md"), "# edited after preview\n");
		const remote: KnowledgeCloudNote = {
			path: "Home.md",
			text: "# remote\n",
			hash: hash("# remote\n"),
			version: '"v2"',
			bytes: 9,
			lastModified: null,
		};
		const result = await syncCloudNotes(
			{
				read: async () => remote,
				write: async () => {
					throw new Error("must not write");
				},
			},
			{
				mode: "pull",
				resolution: "remote",
				bindingRevision: binding.revision,
				paths: ["Home.md"],
				previews: [
					{
						path: "Home.md",
						localHash: hash("# local\n"),
						remoteHash: remote.hash,
						remoteVersion: remote.version,
					},
				],
			},
			vaultOps,
		);
		expect(result.items[0]).toMatchObject({ status: "conflict" });
		expect(await readFile(join(vault, "Home.md"), "utf8")).toBe("# edited after preview\n");
	});

	it("returns a conflict when the remote version changed after its preview", async () => {
		const { vault, binding, vaultOps } = await fixture();
		await writeFile(join(vault, "Home.md"), "# local\n");
		const newerRemote: KnowledgeCloudNote = {
			path: "Home.md",
			text: "# newer remote\n",
			hash: hash("# newer remote\n"),
			version: '"v3"',
			bytes: 15,
			lastModified: null,
		};
		const result = await syncCloudNotes(
			{
				read: async () => newerRemote,
				write: async () => {
					throw new Error("must not write");
				},
			},
			{
				mode: "push",
				resolution: "local",
				bindingRevision: binding.revision,
				paths: ["Home.md"],
				previews: [
					{
						path: "Home.md",
						localHash: hash("# local\n"),
						remoteHash: hash("# old remote\n"),
						remoteVersion: '"v2"',
					},
				],
			},
			vaultOps,
		);
		expect(result.items[0]).toMatchObject({ status: "conflict" });
	});
});
