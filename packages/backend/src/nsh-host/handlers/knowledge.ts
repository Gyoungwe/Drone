import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { dailyWorkspaceDir } from "../../memory/placement";
import { protectedRootReason } from "../../project/project-space";
import { MAX_FRAME_BYTES } from "../protocol";
import { privateState } from "../state";
import {
	type FileDiffPreview,
	type KnowledgeDocument,
	type KnowledgeNode,
	type KnowledgeRelations,
	type KnowledgeTidyReport,
	type KnowledgeVaultInfo,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
} from "../types";
import { pick, requireDirectory } from "./conversation-files";
import {
	assertRegularNote,
	collectMarkdownFiles,
	composeNoteContent,
	computeNoteRelations,
	expandHomePath,
	isTimestampMismatch,
	parseTags,
	parseTidyApplyResult,
	parseTidyPlanSummary,
	parseTitle,
	scanTree,
	searchVaultNotes,
} from "./knowledge-helpers";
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

type TidyReportResult = KnowledgeTidyReport & {
	readonly mode?: "auto-fix" | "check-only";
	readonly batchId?: string;
};

function checkProtectedVaultRoot(root: string): void {
	const home = realpathSync.native(homedir());
	if (protectedRootReason(root, home, dailyWorkspaceDir(home))) {
		throw new NshHostError("INVALID_PATH", "Protected vault root");
	}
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

export function createKnowledgeHandlers(ctx: NshHostContext, choose = pick): Record<string, RpcHandler> {
	const access = vaultAccess(ctx);
	return {
		...readNotes(access),
		...writeNotes(access),
		...manageNotes(access),
		...vaultActions(ctx, access, choose),
		...tidy(ctx, access),
	};
}

function readNotes({ activeVault, resolveNotePath }: Access): Record<string, RpcHandler> {
	return {
		"knowledge.tree": async (rawOptions): Promise<KnowledgeNode[]> => {
			const root = (await activeVault()).path;
			const includeHidden =
				typeof rawOptions === "object" &&
				rawOptions !== null &&
				(rawOptions as { includeHidden?: unknown }).includeHidden === true;
			return scanTree(root, root, includeHidden);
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
			return searchVaultNotes((await activeVault()).path, query);
		},

		"knowledge.relations": async (rawPath): Promise<KnowledgeRelations> => {
			const { vaultRoot, absPath, relPath } = await resolveNotePath(String(rawPath ?? ""));
			if (!existsSync(absPath)) throw new NshHostError("NOT_FOUND", `Knowledge note not found: ${relPath}`);
			return computeNoteRelations(vaultRoot, relPath, await readBounded(absPath));
		},
	};
}

function writeNotes({ resolveNotePath }: Access): Record<string, RpcHandler> {
	return {
		"knowledge.applyPatch": async (rawPath, rawNextContent, rawOptions): Promise<FileDiffPreview> => {
			if (typeof rawNextContent !== "string") {
				throw new NshHostError("INVALID_ARGS", "knowledge.applyPatch requires string nextContent");
			}
			const { absPath, relPath, vaultRoot } = await resolveNotePath(String(rawPath ?? ""));
			const opts = (rawOptions ?? {}) as { expectedUpdatedAt?: unknown };
			const exists = existsSync(absPath);
			if (exists && opts.expectedUpdatedAt !== undefined) {
				const actualMs = Math.floor((await stat(absPath)).mtimeMs);
				if (isTimestampMismatch(opts.expectedUpdatedAt, actualMs)) {
					throw new NshHostError("CONFLICT", "Note modified externally");
				}
			}
			const before = exists ? await readBounded(absPath) : "";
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
			const fullContent = composeNoteContent(input.title, input.content ?? "", tags);
			await mkdir(dirname(absPath), { recursive: true });
			await writeFile(absPath, fullContent, { flag: "wx", mode: 0o600 });
			if ((await readBounded(absPath)) !== fullContent) throw new Error("Write verification failed");
			const info = await stat(absPath);
			return {
				path: relPath,
				title: input.title ?? parseTitle(absPath, fullContent),
				content: fullContent,
				updatedAt: Math.floor(info.mtimeMs),
				tags: parseTags(fullContent),
			};
		},
	};
}

function manageNotes({ resolveNotePath }: Access): Record<string, RpcHandler> {
	return {
		"knowledge.renameNote": async (rawOldPath, rawNewPath): Promise<KnowledgeNode> => {
			const oldInput = String(rawOldPath ?? "");
			const newInput = String(rawNewPath ?? "");
			const source = await resolveNotePath(oldInput);
			const target = await resolveNotePath(newInput);
			await assertRegularNote(oldInput, source.vaultRoot, source.absPath, source.relPath);
			const rawNewTarget = isAbsolute(newInput) ? resolve(newInput) : resolve(target.vaultRoot, newInput);
			if (lstatSync(rawNewTarget, { throwIfNoEntry: false })?.isSymbolicLink()) {
				throw new NshHostError("INVALID_PATH", "Symlink target is not supported");
			}
			if (source.absPath !== target.absPath) {
				if (lstatSync(target.absPath, { throwIfNoEntry: false })) {
					throw new NshHostError("CONFLICT", `Target note already exists: ${target.relPath}`);
				}
				await mkdir(dirname(target.absPath), { recursive: true });
				if ((await assertPathWithinRoots(target.absPath, [target.vaultRoot])) !== target.absPath) {
					throw new NshHostError("INVALID_PATH", "Target path changed");
				}
				await rename(source.absPath, target.absPath);
			}
			const content = await readBounded(target.absPath);
			return {
				id: target.relPath,
				path: target.relPath,
				title: parseTitle(target.absPath, content),
				kind: "note",
				tags: parseTags(content),
			};
		},

		"knowledge.deleteNote": async (rawPath): Promise<{ deleted: true; path: string }> => {
			const input = String(rawPath ?? "");
			const { vaultRoot, absPath, relPath } = await resolveNotePath(input);
			await assertRegularNote(input, vaultRoot, absPath, relPath);
			await unlink(absPath);
			return { deleted: true, path: relPath };
		},
	};
}

function vaultActions(
	ctx: NshHostContext,
	{ listVaults, vaults }: Access,
	choose: typeof pick,
): Record<string, RpcHandler> {
	let selectedVault: string | undefined;
	async function checkVaultFolder(rawPath: string): Promise<string> {
		const root = await publicPath(ctx, await resolveCanonicalPath(rawPath), true);
		checkProtectedVaultRoot(root);
		return requireDirectory({ ...ctx, workspaceRoots: new Set([root]) }, root);
	}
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

		"knowledge.pickVaultFolder": async (): Promise<string | null> => {
			const chosen = await choose(true, ctx.defaultCwd, true);
			if (!chosen) return null;
			selectedVault = await checkVaultFolder(chosen);
			return selectedVault;
		},

		"knowledge.bindVault": async (rawInput): Promise<KnowledgeVaultInfo> => {
			const input = (rawInput ?? {}) as { name?: string; path?: string };
			const expanded = expandHomePath(String(input.path ?? ""));
			if (!expanded || !isAbsolute(expanded)) {
				throw new NshHostError("INVALID_PATH", "Vault path must be an absolute path");
			}
			const canonicalCandidate = await resolveCanonicalPath(expanded).catch(() => expanded);
			const picked = Boolean(
				selectedVault && (expanded === selectedVault || canonicalCandidate === selectedVault),
			);
			const path = picked ? await checkVaultFolder(expanded) : await workspacePath(ctx, expanded, true);
			if (picked && path !== selectedVault) {
				throw new NshHostError("INVALID_PATH", "Vault folder changed");
			}
			await mkdir(path, { recursive: true });
			const name = input.name?.trim() || basename(path);
			const bound = { id: path, name, path, active: true };
			await ctx.activateVault?.(path);
			await vaults.update((old) => [
				bound,
				...old.filter((v) => v.path !== path).map((v) => ({ ...v, active: false })),
			]);
			if (picked) {
				ctx.workspaceRoots.add(path);
				selectedVault = undefined;
			}
			const files = await collectMarkdownFiles(bound.path);
			return { id: bound.id, name: bound.name, path: bound.path, noteCount: files.length, active: true };
		},
	};
}

function tidy(ctx: NshHostContext, { activeVault }: Access): Record<string, RpcHandler> {
	return {
		"knowledge.runTidy": async (rawVaultPath, rawOptions): Promise<TidyReportResult> => {
			const vaultArg = typeof rawVaultPath === "string" ? rawVaultPath.trim() : "";
			const opts = (
				typeof rawVaultPath === "object" && rawVaultPath !== null ? rawVaultPath : (rawOptions ?? {})
			) as { mode?: unknown };
			const mode: "auto-fix" | "check-only" = opts.mode === "check-only" ? "check-only" : "auto-fix";
			const activePath = (await activeVault()).path;
			const targetRoot = vaultArg ? expandHomePath(vaultArg) : activePath;
			if (targetRoot !== activePath) throw new NshHostError("INVALID_PATH", "Vault is not active");
			const service = ctx.backend.knowledgeRead;
			if (!service) throw new NshHostError("SERVICE_UNAVAILABLE", "Knowledge service unavailable");
			const binding = await service.query("binding", {}, ctx.defaultCwd);
			if (!binding || typeof binding !== "object" || !("vault" in binding) || binding.vault !== targetRoot)
				throw new NshHostError("VAULT_MISMATCH", "pi-knowledge must be bound to this Vault");
			const plan = await service.act("createTidyPlan", {}, ctx.defaultCwd);
			const { issuesFound, planId, revision } = parseTidyPlanSummary(plan);
			const checkedFiles = (await collectMarkdownFiles(targetRoot)).length;
			if (mode === "check-only" || issuesFound === 0) {
				const summary =
					issuesFound === 0
						? "Vault check complete: no issues found."
						: `Check-only report: ${issuesFound} suggested changes found. No files changed.`;
				return { checkedFiles, issuesFound, fixedCount: 0, mode, summary };
			}
			const applyInput = {
				...(planId ? { planId } : {}),
				...(revision !== undefined ? { revision } : {}),
				exclude: [],
			};
			const applied = await service.act("tidyApply", applyInput, ctx.defaultCwd);
			const { fixedCount, batchId } = parseTidyApplyResult(applied);
			return {
				checkedFiles,
				issuesFound,
				fixedCount,
				mode,
				...(batchId ? { batchId } : {}),
				summary: `Tidy applied ${fixedCount} of ${issuesFound} suggested changes.`,
			};
		},
	};
}
