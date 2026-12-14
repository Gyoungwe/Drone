import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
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
	assertNoSymlinkInVaultPath,
	assertRegularNote,
	collectMarkdownFiles,
	composeNoteContent,
	expandHomePath,
	isTimestampMismatch,
	parseTags,
	parseTidyApplyResult,
	parseTidyPlanSummary,
	parseTitle,
	resolveNoteRelations,
	resolveRenameTarget,
	scanTree,
	searchVault,
	toPosixRel,
} from "./knowledge-helpers";
import { createKnowledgeProposalHandlers } from "./knowledge-proposals";
import {
	assertPathWithinRoots,
	buildUnifiedDiff,
	isProtectedRoot,
	publicPath,
	readBounded,
	resolveCanonicalPath,
	workspacePath,
	writeChecked,
} from "./workspace";

const assertNotProtectedVaultRoot = (root: string): void => {
	if (isProtectedRoot(root)) throw new NshHostError("INVALID_PATH", "Protected vault root");
};

async function validatePersistedVaultRoot(ctx: NshHostContext, rawPath: unknown): Promise<string> {
	if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0") || !isAbsolute(rawPath))
		throw new NshHostError("INVALID_PATH", "Vault path must be an absolute path");
	const info = lstatSync(rawPath, { throwIfNoEntry: false });
	if (!info || info.isSymbolicLink() || !info.isDirectory())
		throw new NshHostError("INVALID_PATH", "Vault path is not a regular directory");
	let canonical = "";
	try {
		canonical = realpathSync(rawPath);
	} catch {
		throw new NshHostError("INVALID_PATH", "Vault path unavailable");
	}
	if (canonical !== rawPath) throw new NshHostError("INVALID_PATH", "Vault path changed");
	assertNotProtectedVaultRoot(canonical);
	await publicPath(ctx, canonical, true);
	return canonical;
}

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

function vaultAccess(ctx: NshHostContext) {
	const vaults = privateState<VaultEntry[]>(
		ctx,
		`vaults-${createHash("sha256").update(ctx.defaultCwd).digest("hex")}`,
		() => [],
	);
	async function listVaults(savedOnly = false) {
		const rows = await vaults.read();
		if (!Array.isArray(rows)) throw new NshHostError("INVALID_PATH", "Invalid persisted vault registry");
		if (rows.length) {
			for (const row of rows) {
				if (!row || typeof row !== "object" || Array.isArray(row))
					throw new NshHostError("INVALID_PATH", "Invalid persisted vault entry");
				await validatePersistedVaultRoot(ctx, row.path);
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
		return { vaultRoot, absPath, relPath: toPosixRel(vaultRoot, absPath) };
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
		...readNotes(ctx, access),
		...writeNotes(access),
		...manageNotes(access),
		...vaultActions(ctx, access, choose),
		...tidy(ctx, access),
		...createKnowledgeProposalHandlers(ctx),
	};
}

function readNotes(
	ctx: NshHostContext,
	{ activeVault, resolveNotePath }: Access,
): Record<string, RpcHandler> {
	return {
		"knowledge.tree": async (rawOptions): Promise<KnowledgeNode[]> => {
			const root = (await activeVault()).path;
			const includeHidden =
				Boolean(rawOptions) && (rawOptions as { includeHidden?: unknown }).includeHidden === true;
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
			return query ? searchVault(ctx, (await activeVault()).path, query) : [];
		},

		"knowledge.relations": async (rawPath): Promise<KnowledgeRelations> => {
			const { vaultRoot, absPath, relPath } = await resolveNotePath(String(rawPath ?? ""));
			if (!existsSync(absPath)) throw new NshHostError("NOT_FOUND", `Knowledge note not found: ${relPath}`);
			return resolveNoteRelations(ctx, vaultRoot, relPath, await readBounded(absPath));
		},
	};
}

function writeNotes({ resolveNotePath }: Access): Record<string, RpcHandler> {
	return {
		"knowledge.applyPatch": async (rawPath, rawNextContent, rawOptions): Promise<FileDiffPreview> => {
			if (typeof rawNextContent !== "string")
				throw new NshHostError("INVALID_ARGS", "knowledge.applyPatch requires string nextContent");
			const rawInput = String(rawPath ?? "");
			const { absPath, relPath, vaultRoot } = await resolveNotePath(rawInput);
			assertNoSymlinkInVaultPath(vaultRoot, isAbsolute(rawInput) ? rawInput : resolve(vaultRoot, rawInput));
			const existingInfo = lstatSync(absPath, { throwIfNoEntry: false });
			if (existingInfo && (existingInfo.isSymbolicLink() || !existingInfo.isFile()))
				throw new NshHostError("INVALID_PATH", "Only regular Markdown notes are supported");
			const opts = (rawOptions ?? {}) as { expectedUpdatedAt?: unknown };
			if (opts.expectedUpdatedAt !== undefined && opts.expectedUpdatedAt !== null) {
				if (
					!existingInfo ||
					isTimestampMismatch(opts.expectedUpdatedAt, Math.floor((await stat(absPath)).mtimeMs))
				)
					throw new NshHostError("CONFLICT", "Note modified externally");
			}
			const before = existingInfo ? await readBounded(absPath) : "";
			await mkdir(dirname(absPath), { recursive: true });
			await writeChecked(absPath, rawNextContent, [vaultRoot]);
			const unifiedDiff = buildUnifiedDiff(relPath, before, rawNextContent);
			return { path: relPath, before, after: rawNextContent, unifiedDiff };
		},

		"knowledge.createNote": async (rawInput): Promise<KnowledgeDocument> => {
			const input = (rawInput ?? {}) as {
				path?: string;
				title?: string;
				content?: string;
				tags?: readonly string[];
			};
			const relInput = input.path?.trim() || `${(input.title || "note").replaceAll(/\s+/g, "-")}.md`;
			const { vaultRoot, absPath, relPath } = await resolveNotePath(relInput);
			assertNoSymlinkInVaultPath(vaultRoot, isAbsolute(relInput) ? relInput : resolve(vaultRoot, relInput));
			const fullContent = composeNoteContent(input.title, input.content ?? "", input.tags ?? []);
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
			const source = await resolveNotePath(oldInput);
			await assertRegularNote(oldInput, source.vaultRoot, source.absPath, source.relPath);
			const { realParent, finalTarget } = await resolveRenameTarget(source, String(rawNewPath ?? ""));
			if (source.absPath !== finalTarget) {
				await mkdir(realParent, { recursive: true });
				if ((await assertPathWithinRoots(realParent, [source.vaultRoot])) !== realParent)
					throw new NshHostError("INVALID_PATH", "Target path changed");
				await rename(source.absPath, finalTarget);
			}
			const finalRel = toPosixRel(source.vaultRoot, finalTarget);
			const content = await readBounded(finalTarget);
			const title = parseTitle(finalTarget, content);
			return { id: finalRel, path: finalRel, title, kind: "note", tags: parseTags(content) };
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

async function checkVaultFolder(ctx: NshHostContext, rawPath: string): Promise<string> {
	const root = await publicPath(ctx, await resolveCanonicalPath(rawPath), true);
	assertNotProtectedVaultRoot(root);
	return requireDirectory({ ...ctx, workspaceRoots: new Set([root]) }, root);
}

async function resolveBindPath(
	ctx: NshHostContext,
	expanded: string,
	selection: { current: string | undefined },
): Promise<{ path: string; picked: boolean }> {
	const pending = selection.current;
	const canonical = pending ? await resolveCanonicalPath(expanded).catch(() => expanded) : "";
	const picked = Boolean(
		pending && selection.current === pending && (expanded === pending || canonical === pending),
	);
	if (picked) selection.current = undefined;
	if (picked && pending && lstatSync(pending, { throwIfNoEntry: false })?.isSymbolicLink())
		throw new NshHostError("INVALID_PATH", "Vault folder changed");
	const path = picked ? await checkVaultFolder(ctx, expanded) : await workspacePath(ctx, expanded, true);
	if (picked && path !== pending) throw new NshHostError("INVALID_PATH", "Vault folder changed");
	assertNotProtectedVaultRoot(path);
	const existing = lstatSync(path, { throwIfNoEntry: false });
	if (existing && !existing.isDirectory())
		throw new NshHostError("INVALID_PATH", "Vault path is not a directory");
	return { path, picked };
}

function vaultActions(
	ctx: NshHostContext,
	{ listVaults, vaults }: Access,
	choose: typeof pick,
): Record<string, RpcHandler> {
	const selection: { current: string | undefined } = { current: undefined };
	return {
		"knowledge.listVaults": async (): Promise<KnowledgeVaultInfo[]> => {
			const results: KnowledgeVaultInfo[] = [];
			for (const v of await listVaults())
				results.push({ ...v, noteCount: (await collectMarkdownFiles(v.path)).length });
			return results;
		},

		"knowledge.pickVaultFolder": async (): Promise<string | null> => {
			selection.current = undefined;
			const chosen = await choose(true, ctx.defaultCwd, true);
			if (!chosen) return null;
			selection.current = await checkVaultFolder(ctx, chosen);
			return selection.current;
		},

		"knowledge.bindVault": async (rawInput): Promise<KnowledgeVaultInfo> => {
			const input = (rawInput ?? {}) as { name?: string; path?: string };
			const expanded = expandHomePath(String(input.path ?? ""));
			if (!expanded || !isAbsolute(expanded))
				throw new NshHostError("INVALID_PATH", "Vault path must be an absolute path");
			const { path, picked } = await resolveBindPath(ctx, expanded, selection);
			await mkdir(path, { recursive: true });
			const bound = { id: path, name: input.name?.trim() || basename(path), path, active: true };
			const addedRoot = picked && !ctx.workspaceRoots.has(path);
			await ctx.activateVault?.(path);
			if (addedRoot) ctx.workspaceRoots.add(path);
			try {
				await vaults.update((old) => [
					bound,
					...old.filter((v) => v.path !== path).map((v) => ({ ...v, active: false })),
				]);
			} catch (error) {
				if (addedRoot) ctx.workspaceRoots.delete(path);
				throw error;
			}
			return { ...bound, noteCount: (await collectMarkdownFiles(bound.path)).length };
		},
	};
}

function tidy(ctx: NshHostContext, { activeVault }: Access): Record<string, RpcHandler> {
	return {
		"knowledge.runTidy": async (rawVaultPath, rawOptions): Promise<TidyReportResult> => {
			const vaultArg = typeof rawVaultPath === "string" ? rawVaultPath.trim() : "";
			const hasRawOpts = rawOptions !== undefined && rawOptions !== null;
			if (hasRawOpts && (typeof rawOptions !== "object" || Array.isArray(rawOptions)))
				throw new NshHostError("INVALID_ARGS", "Invalid tidy options");
			const opts = (typeof rawVaultPath === "object" && rawVaultPath ? rawVaultPath : (rawOptions ?? {})) as {
				mode?: unknown;
			};
			if (opts.mode !== undefined && opts.mode !== "auto-fix" && opts.mode !== "check-only")
				throw new NshHostError("INVALID_ARGS", "Invalid tidy mode");
			const mode: "auto-fix" | "check-only" = opts.mode === "check-only" ? "check-only" : "auto-fix";
			const activePath = (await activeVault()).path;
			const expandedVault = vaultArg ? expandHomePath(vaultArg) : "";
			if (expandedVault && !isAbsolute(expandedVault))
				throw new NshHostError("INVALID_PATH", "Vault path must be an absolute path");
			const targetRoot = expandedVault
				? await resolveCanonicalPath(expandedVault).catch(() => "")
				: activePath;
			if (!targetRoot || targetRoot !== activePath)
				throw new NshHostError("INVALID_PATH", "Vault is not active");
			const service = ctx.backend.knowledgeRead;
			if (!service) throw new NshHostError("SERVICE_UNAVAILABLE", "Knowledge service unavailable");
			const binding = await service.query("binding", {}, ctx.defaultCwd);
			const boundVault =
				binding && typeof binding === "object" && "vault" in binding && typeof binding.vault === "string"
					? await resolveCanonicalPath(binding.vault).catch(() => "")
					: "";
			if (!boundVault || boundVault !== targetRoot)
				throw new NshHostError("VAULT_MISMATCH", "pi-knowledge must be bound to this Vault");
			const { issuesFound, planId, revision } = parseTidyPlanSummary(
				await service.act("createTidyPlan", {}, ctx.defaultCwd),
			);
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
			const { fixedCount, batchId } = parseTidyApplyResult(
				await service.act("tidyApply", applyInput, ctx.defaultCwd),
			);
			const summary = `Tidy applied ${fixedCount} of ${issuesFound} suggested changes.`;
			return { checkedFiles, issuesFound, fixedCount, mode, ...(batchId ? { batchId } : {}), summary };
		},
	};
}
