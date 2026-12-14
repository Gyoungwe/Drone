import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { NshHostContext, RpcHandler } from "../types";
import { createKnowledgeHandlers } from "./knowledge";
import { parseFrontmatter, parseTitle } from "./knowledge-helpers";

function invoke(handlers: Record<string, RpcHandler>, name: string, ...args: unknown[]) {
	const fn = handlers[name];
	if (!fn) throw new Error(`Missing handler: ${name}`);
	return fn(...args);
}

it("delegates knowledge.search and knowledge.relations to pi-knowledge when bound to active vault", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "kb-delegate-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "work");
	const vaultDir = join(cwd, "vault");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(vaultDir, { recursive: true })]);
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	await writeFile(join(vaultDir, "target.md"), "---\ntags: [rna]\n---\n# Target\n\nBody\n");
	await writeFile(join(vaultDir, "related.md"), "---\ntags: [rna]\n---\n# Related\n");

	const query = vi.fn(async (q: string) => {
		if (q === "binding") return { vault: vaultDir, revision: 7 };
		if (q === "search") {
			return {
				coverage: "ready",
				hits: [{ path: "target.md", title: "Indexed Target", text: "indexed snippet" }],
			};
		}
		if (q === "links") {
			return {
				path: "target.md",
				incoming: [{ path: "linker.md", title: "Graph Linker", exists: true }],
				outgoing: [],
			};
		}
		return null;
	});
	const ctx: NshHostContext = {
		backend: {
			knowledgeRead: { query, act: vi.fn() } as unknown as NonNullable<
				NshHostContext["backend"]["knowledgeRead"]
			>,
		},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		emitEvent: () => undefined,
	};
	const handlers = createKnowledgeHandlers(ctx);
	await invoke(handlers, "knowledge.bindVault", { name: "Vault", path: vaultDir });

	const hits = await invoke(handlers, "knowledge.search", "target");
	expect(hits).toEqual([
		expect.objectContaining({ path: "target.md", title: "Indexed Target", content: "indexed snippet" }),
	]);
	expect(query).toHaveBeenCalledWith("search", { query: "target", revision: 7, limit: 100 }, cwd);

	const rels = await invoke(handlers, "knowledge.relations", "target.md");
	expect(rels).toMatchObject({
		path: "target.md",
		backlinks: [{ path: "linker.md", title: "Graph Linker", tags: [] }],
		related: [expect.objectContaining({ path: "related.md", sharedTags: ["rna"] })],
	});
	expect(query).toHaveBeenCalledWith("links", { path: "target.md", revision: 7 }, cwd);
});

it("handles malformed YAML frontmatter gracefully without throwing", () => {
	const broken = "---\n: : [invalid\n---\n# Fallback Title\nBody\n";
	expect(parseFrontmatter(broken)).toEqual({ tags: [] });
	expect(parseTitle("/vault/note.md", broken)).toBe("Fallback Title");
});
