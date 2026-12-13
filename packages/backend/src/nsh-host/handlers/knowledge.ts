import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { MAX_FRAME_BYTES } from "../protocol";
import { privateState } from "../state";
import {
	type FileDiffPreview,
	type KnowledgeDocument,
	type KnowledgeNode,
	type KnowledgeTidyReport,
	type KnowledgeVaultInfo,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
} from "../types";
import {
	assertPathWithinRoots,
	buildUnifiedDiff,
	publicPath,
	readBounded,
	resolveCanonicalPath,
	workspacePath,
	writeChecked,
} from "./workspace";

interface VaultEntry {
	id: string;
	name: string;
	path: string;
	active: boolean;
}

function parseTags(content: string): string[] {
	const match = content.match(/^---\n([\s\S]*?)\n---/);
	if (!match?.[1]) return [];
	const tagLine = match[1].match(/^tags:\s*\[([^\]]*)\]/m);
	if (!tagLine?.[1]) return [];
	return tagLine[1]
		.split(",")
		.map((t) => t.trim().replaceAll(/^["']|["']$/g, ""))
		.filter(Boolean);
}

function parseTitle(filePath: string, content: string): string {
	const heading = content.match(/^#\s+(.+)$/m);
	if (heading?.[1]) return heading[1].trim();
	return basename(filePath, extname(filePath));
}

async function scanTree(root: string, dir: string): Promise<KnowledgeNode[]> {
	if (!existsSync(dir)) return [];
	const entries = await readdir(dir, { withFileTypes: true });
	const nodes: KnowledgeNode[] = [];
	for (const entry of entries) {
		if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
		const full = join(dir, entry.name);
		const rel = relative(root, full);
		if (entry.isDirectory()) {
			nodes.push({
				id: rel,
				path: rel,
				title: entry.name,
				kind: "folder",
				children: await scanTree(root, full),
			});
		} else if (entry.isFile() && entry.name.endsWith(".md")) {
			const raw = await readBounded(full);
			nodes.push({
				id: rel,
				path: rel,
				title: parseTitle(full, raw),
				kind: "note",
				tags: parseTags(raw),
			});
		}
	}
	return nodes.sort((a, b) => a.title.localeCompare(b.title));
}

async function collectMarkdownFiles(dir: string): Promise<string[]> {
	if (!existsSync(dir)) return [];
	const result: string[] = [];
	const entries = await readdir(dir, { withFileTypes: true });
	for (const entry of entries) {
		if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			result.push(...(await collectMarkdownFiles(full)));
		} else if (entry.isFile() && entry.name.endsWith(".md")) {
			result.push(full);
		}
	}
	return result;
}

function vaultAccess(ctx: NshHostContext) {
	const vaults = privateState<VaultEntry[]>(
		ctx,
		`vaults-${createHash("sha256").update(ctx.defaultCwd).digest("hex")}`,
		() => [],
	);
	async function listVaults(savedOnly = false) {
		const rows = await vaults.read();
		if (rows.length) {
			for (const row of rows) {
				const canonical = await assertPathWithinRoots(row.path, ctx.workspaceRoots);
				if (canonical !== row.path) throw new NshHostError("INVALID_PATH", "Vault path changed");
				await publicPath(ctx, canonical, true);
			}
			const current = rows.find((row) => row.active);
			if (current) await ctx.activateVault?.(current.path);
			return rows;
		}
		if (savedOnly) return [];
		const binding = await ctx.backend.knowledgeRead?.query("binding", {}, ctx.defaultCwd);
		if (!binding || typeof binding !== "object" || !("vault" in binding) || typeof binding.vault !== "string")
			return [];
		if (!isAbsolute(binding.vault)) throw new NshHostError("INVALID_PATH", "Expected absolute Vault path");
		const path = await publicPath(ctx, await resolveCanonicalPath(binding.vault), true);
		return [{ id: "pi-knowledge", name: basename(path), path, active: true }];
	}
	async function activeVault() {
		const row = (await listVaults()).find((v) => v.active);
		if (!row) throw new NshHostError("NOT_FOUND", "Bind a Vault first");
		return row;
	}
	const resolveNotePath = async (
		rawPath: string,
	): Promise<{ vaultRoot: string; absPath: string; relPath: string }> => {
		const vaultRoot = (await activeVault()).path;
		await mkdir(vaultRoot, { recursive: true });
		if (!rawPath.endsWith(".md")) throw new NshHostError("INVALID_PATH", "Expected Markdown note");
		const target = isAbsolute(rawPath) ? rawPath : resolve(vaultRoot, rawPath);
		const absPath = await assertPathWithinRoots(target, [vaultRoot]);
		if (!absPath.endsWith(".md")) throw new NshHostError("INVALID_PATH", "Expected Markdown target");
		return { vaultRoot, absPath, relPath: relative(vaultRoot, absPath) };
	};

	return { vaults, activeVault, listVaults, resolveNotePath };
}
type Access = ReturnType<typeof vaultAccess>;
export async function restoreVault(ctx: NshHostContext) {
	await vaultAccess(ctx).listVaults(true);
}

export function createKnowledgeHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const access = vaultAccess(ctx);
	return { ...readNotes(access), ...writeNotes(access), ...vaultActions(ctx, access), ...tidy(ctx, access) };
}
function readNotes({ activeVault, resolveNotePath }: Access): Record<string, RpcHandler> {
	return {
		"knowledge.tree": async (): Promise<KnowledgeNode[]> => {
			const root = (await activeVault()).path;
			return scanTree(root, root);
		},

		"knowledge.read": async (rawPath): Promise<KnowledgeDocument> => {
			const { absPath, relPath } = await resolveNotePath(String(rawPath ?? ""));
			if (!existsSync(absPath)) throw new NshHostError("NOT_FOUND", `Knowledge note not found: ${relPath}`);
			const [content, info] = await Promise.all([readBounded(absPath), stat(absPath)]);
			const note = {
				path: relPath,
				title: parseTitle(absPath, content),
				content,
				updatedAt: Math.floor(info.mtimeMs),
				tags: parseTags(content),
			};
			if (Buffer.byteLength(JSON.stringify(note)) > MAX_FRAME_BYTES - 64 * 1024)
				throw new NshHostError("INVALID_FILE", "Encoded note exceeds RPC response budget");
			return note;
		},

		"knowledge.search": async (rawQuery): Promise<KnowledgeDocument[]> => {
			const query = String(rawQuery ?? "")
				.trim()
				.toLowerCase();
			if (!query) return [];
			const root = (await activeVault()).path;
			const files = await collectMarkdownFiles(root);
			const hits: KnowledgeDocument[] = [];
			let remaining = 128 * 1024 - 2;
			for (const file of files) {
				const content = await readBounded(file);
				const index = content.toLowerCase().indexOf(query);
				const path = relative(root, file);
				if (index < 0 && !path.toLowerCase().includes(query)) continue;
				const start = Math.max(0, index - 128);
				const hit = {
					path,
					title: parseTitle(file, content).slice(0, 200),
					content: content.slice(start, start + 1024),
					updatedAt: Math.floor((await stat(file)).mtimeMs),
					tags: parseTags(content)
						.slice(0, 16)
						.map((tag) => tag.slice(0, 64)),
				};
				remaining -= Buffer.byteLength(JSON.stringify(hit)) + Number(hits.length > 0);
				if (remaining < 0) break;
				hits.push(hit);
				if (hits.length === 100) break;
			}
			return hits;
		},
	};
}
function writeNotes({ resolveNotePath }: Access): Record<string, RpcHandler> {
	return {
		"knowledge.applyPatch": async (rawPath, rawNextContent): Promise<FileDiffPreview> => {
			if (typeof rawNextContent !== "string") {
				throw new NshHostError("INVALID_ARGS", "knowledge.applyPatch requires string nextContent");
			}
			const { absPath, relPath, vaultRoot } = await resolveNotePath(String(rawPath ?? ""));
			const before = existsSync(absPath) ? await readBounded(absPath) : "";
			await mkdir(dirname(absPath), { recursive: true });
			await writeChecked(absPath, rawNextContent, [vaultRoot]);
			return {
				path: relPath,
				before,
				after: rawNextContent,
				unifiedDiff: buildUnifiedDiff(relPath, before, rawNextContent),
			};
		},

		"knowledge.createNote": async (rawInput): Promise<KnowledgeDocument> => {
			const input = (rawInput ?? {}) as {
				path?: string;
				title?: string;
				content?: string;
				tags?: readonly string[];
			};
			const relInput = input.path?.trim() || `${(input.title || "note").replaceAll(/\s+/g, "-")}.md`;
			const { absPath, relPath } = await resolveNotePath(relInput);
			const tags = input.tags ?? [];
			const frontmatter = tags.length > 0 ? `---\ntags: [${tags.join(", ")}]\n---\n\n` : "";
			const heading = input.title ? `# ${input.title}\n\n` : "";
			const body = input.content ?? "";
			const fullContent =
				body.startsWith("---") || body.startsWith("# ") ? body : `${frontmatter}${heading}${body}`;
			await mkdir(dirname(absPath), { recursive: true });
			await writeFile(absPath, fullContent, { flag: "wx", mode: 0o600 });
			if ((await readBounded(absPath)) !== fullContent) throw new Error("Write verification failed");
			const info = await stat(absPath);
			return {
				path: relPath,
				title: input.title ?? parseTitle(absPath, fullContent),
				content: fullContent,
				updatedAt: Math.floor(info.mtimeMs),
				tags,
			};
		},
	};
}
function vaultActions(ctx: NshHostContext, { listVaults, vaults }: Access): Record<string, RpcHandler> {
	return {
		"knowledge.listVaults": async (): Promise<KnowledgeVaultInfo[]> => {
			const results: KnowledgeVaultInfo[] = [];
			for (const vault of await listVaults()) {
				const files = await collectMarkdownFiles(vault.path);
				results.push({
					id: vault.id,
					name: vault.name,
					path: vault.path,
					noteCount: files.length,
					active: vault.active,
				});
			}
			return results;
		},

		"knowledge.bindVault": async (rawInput): Promise<KnowledgeVaultInfo> => {
			const input = (rawInput ?? {}) as { name?: string; path?: string };
			const vaultPath = String(input.path ?? "").trim();
			if (!vaultPath || !isAbsolute(vaultPath)) {
				throw new NshHostError("INVALID_PATH", "Vault path must be an absolute path");
			}
			const path = await workspacePath(ctx, vaultPath, true);
			await mkdir(path, { recursive: true });
			const name = input.name?.trim() || basename(path);
			const bound = { id: path, name, path, active: true };
			await ctx.activateVault?.(path);
			await vaults.update((old) => [
				bound,
				...old.filter((v) => v.path !== path).map((v) => ({ ...v, active: false })),
			]);
			const files = await collectMarkdownFiles(bound.path);
			return { id: bound.id, name: bound.name, path: bound.path, noteCount: files.length, active: true };
		},
	};
}
function tidy(ctx: NshHostContext, { activeVault }: Access): Record<string, RpcHandler> {
	return {
		"knowledge.runTidy": async (rawVaultPath): Promise<KnowledgeTidyReport> => {
			const targetRoot =
				typeof rawVaultPath === "string" && rawVaultPath.trim()
					? rawVaultPath.trim()
					: (await activeVault()).path;
			if (targetRoot !== (await activeVault()).path)
				throw new NshHostError("INVALID_PATH", "Vault is not active");
			const service = ctx.backend.knowledgeRead;
			if (!service) throw new NshHostError("SERVICE_UNAVAILABLE", "Knowledge service unavailable");
			const binding = await service.query("binding", {}, ctx.defaultCwd);
			if (!binding || typeof binding !== "object" || !("vault" in binding) || binding.vault !== targetRoot)
				throw new NshHostError("VAULT_MISMATCH", "pi-knowledge must be bound to this Vault");
			const plan = await service.act("createTidyPlan", {}, ctx.defaultCwd);
			if (
				!plan ||
				typeof plan !== "object" ||
				!("counts" in plan) ||
				!plan.counts ||
				typeof plan.counts !== "object"
			)
				throw new Error("Invalid knowledge tidy plan");
			const counts = Object.values(plan.counts).filter((n): n is number => typeof n === "number");
			const issuesFound = counts.reduce((total, n) => total + n, 0);
			return {
				checkedFiles: (await collectMarkdownFiles(targetRoot)).length,
				issuesFound,
				fixedCount: 0,
				summary: `Tidy plan prepared with ${issuesFound} suggested changes. No files changed.`,
			};
		},
	};
}
