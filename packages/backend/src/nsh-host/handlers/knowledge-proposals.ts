import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, sep } from "node:path";
import type { KnowledgeReader } from "../../extensions/knowledge-reader";
import { dailyWorkspaceDir } from "../../memory/placement";
import { createProjectRoster } from "../../project/project-roster";
import { protectedRootReason } from "../../project/project-space";
import {
	type KnowledgeProposal,
	type KnowledgeProposalPreview,
	type KnowledgeProposalResolution,
	type NshHostContext,
	NshHostError,
	type ResolveKnowledgeProposalOptions,
	type RpcHandler,
} from "../types";
import { expandHomePath } from "./knowledge-helpers";
import { assertPathWithinRoots, buildUnifiedDiff, publicPath, resolveCanonicalPath } from "./workspace";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONFLICT_RE = /changed|hash|conflict|already reviewed|expired|mismatch|disappeared|overwritten/i;
const PROMPT = "将以下 Wiki 提案说明整理为 1-2 句简洁中文摘要，保留关键事实，仅输出正文。";
type Rec = Record<string, unknown>;

const asRec = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null);
const asStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const rawStr = (v: unknown) => (typeof v === "string" ? v : "");
const WIN_PROTECTED_RE =
	/^[a-z]:\\(?:$|windows(?:\\|$)|program files(?: \(x86\))?(?:\\|$)|programdata(?:\\|$)|users$)/i;
const POSIX_SYSTEM_DIRS = new Set(
	"/applications /library /system /users /volumes /bin /boot /dev /etc /home /lib /opt /private /private/etc /private/tmp /private/var /proc /root /sbin /sys /tmp /usr /var".split(
		" ",
	),
);
const fold = (p: string, platform: NodeJS.Platform = process.platform) =>
	platform === "darwin" || platform === "win32" ? p.normalize("NFC").toLowerCase() : p;
const safeRealpath = (p: string) => {
	try {
		return realpathSync.native(p);
	} catch {
		return p;
	}
};

export const normalizePosixTargetPath = (raw: unknown) => {
	const out: string[] = [];
	for (const seg of asStr(raw).replaceAll("\\", "/").split("/")) {
		if (!seg || seg === ".") continue;
		if (seg === "..") out.pop();
		else out.push(seg);
	}
	return out.join("/");
};

function assertId(raw: unknown): string {
	if (typeof raw !== "string" || !UUID_RE.test(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid Wiki proposal id");
	return raw;
}

export function isProtectedPath(
	p: string,
	env?: { platform?: NodeJS.Platform; home?: string; daily?: string; tmp?: string },
): boolean {
	const platform = env?.platform ?? process.platform;
	const pSep = platform === "win32" ? "\\" : sep;
	const home = env?.home ?? safeRealpath(homedir());
	const daily = env?.daily ?? safeRealpath(dailyWorkspaceDir(home));
	const tmp = env?.tmp ?? safeRealpath(tmpdir());
	const [fp, fh, fd, ft] = [p, home, daily, tmp].map((v) => fold(v, platform)) as [
		string,
		string,
		string,
		string,
	];
	const fpPrefix = fp.endsWith(pSep) ? fp : `${fp}${pSep}`;
	const sysProtected = platform === "win32" ? WIN_PROTECTED_RE.test(fp) : POSIX_SYSTEM_DIRS.has(fp);
	return Boolean(
		(!env && protectedRootReason(p, home, daily)) ||
			sysProtected ||
			fp === fh ||
			fh.startsWith(fpPrefix) ||
			fp === ft ||
			fp === fd ||
			fp.startsWith(`${fd}${pSep}`),
	);
}

const isTrustedRoot = (ctx: NshHostContext, dir: string) =>
	!ctx.backend.projectTrust || ctx.backend.projectTrust.read(dir).trusted;

async function candidateRoots(ctx: NshHostContext): Promise<string[]> {
	const listSessionCwds = async () =>
		((await ctx.backend.sessions?.listAllSessions().catch(() => [])) ?? []).map((m) => m.cwd);
	const roster = createProjectRoster({ agentDir: ctx.agentDir, listSessionCwds });
	const registered = await roster.list().then(
		(r) => r.projects,
		() => [] as string[],
	);
	const roots = new Set<string>();
	for (const raw of [ctx.defaultCwd, ...ctx.workspaceRoots, ...registered]) {
		const canonical = raw?.trim() ? await resolveCanonicalPath(raw).catch(() => "") : "";
		if (!canonical || roots.has(canonical) || isProtectedPath(canonical)) continue;
		const safe = await publicPath(ctx, canonical).catch(() => "");
		if (safe && statSync(safe, { throwIfNoEntry: false })?.isDirectory()) roots.add(safe);
	}
	return [...roots];
}

async function allowedRoots(ctx: NshHostContext): Promise<string[]> {
	return (await candidateRoots(ctx)).filter((dir) => isTrustedRoot(ctx, dir));
}

async function resolveCwd(ctx: NshHostContext, raw: unknown): Promise<string | undefined> {
	if (raw == null) return undefined;
	if (typeof raw !== "string" || !raw.trim() || raw.includes("\0"))
		throw new NshHostError("INVALID_PATH", "Invalid project path");
	const expanded = expandHomePath(raw);
	if (!expanded || !isAbsolute(expanded))
		throw new NshHostError("INVALID_PATH", "Project path must be absolute");
	let canonical: string;
	try {
		canonical = await resolveCanonicalPath(expanded);
	} catch {
		throw new NshHostError("INVALID_PATH", "Project path must be an existing directory");
	}
	await publicPath(ctx, canonical);
	if (isProtectedPath(canonical)) throw new NshHostError("INVALID_PATH", "Protected project path");
	const safe = await assertPathWithinRoots(expanded, await candidateRoots(ctx));
	if (isProtectedPath(safe)) throw new NshHostError("INVALID_PATH", "Protected project path");
	if (!statSync(safe, { throwIfNoEntry: false })?.isDirectory())
		throw new NshHostError("INVALID_PATH", "Project path must be an existing directory");
	if (!isTrustedRoot(ctx, safe)) throw new NshHostError("UNTRUSTED", "Project is not trusted");
	return publicPath(ctx, safe);
}

async function polishSummary(ctx: NshHostContext, cache: Map<string, string>, id: string, raw: string) {
	const trimmed = raw.trim();
	const fn = ctx.backend.completeSummary;
	if (!trimmed || !fn || (trimmed.length <= 140 && !trimmed.includes("\n"))) return trimmed;
	const key = `${id}:${createHash("sha256").update(trimmed).digest("hex")}`;
	const hit = cache.get(key);
	if (hit) {
		cache.delete(key);
		cache.set(key, hit);
		return hit;
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	const task = Promise.resolve()
		.then(() => fn(PROMPT, trimmed.slice(0, 2000), 240))
		.catch(() => null);
	const out = await Promise.race([
		task,
		new Promise<null>((r) => {
			timer = setTimeout(() => r(null), 2_500);
		}),
	]).finally(() => timer && clearTimeout(timer));
	const text = asStr(out);
	if (!text) return trimmed;
	if (cache.size >= 256) cache.delete(cache.keys().next().value as string);
	cache.set(key, text);
	return text;
}

function modelReviewText(rec: Rec): string | undefined {
	const mr = asRec(rec.modelReview);
	const detail = mr
		? [asStr(mr.verdict), asStr(mr.summary) || asStr(mr.rationale) || asStr(mr.reason)]
				.filter(Boolean)
				.join(": ")
		: "";
	return asStr(rec.modelReviewSummary) || detail || undefined;
}

function resolveCreatedAt(rec: Rec): string {
	const raw = rec.createdAt;
	const ms =
		typeof raw === "string"
			? Date.parse(raw)
			: typeof raw === "number"
				? raw
				: typeof rec.expiresAt === "number"
					? rec.expiresAt - 86_400_000
					: 0;
	return new Date(Number.isFinite(ms) ? ms : 0).toISOString();
}

async function fetchReviews(service: KnowledgeReader, cwd: string) {
	const b = asRec(await service.query("binding", {}, cwd).catch(() => null));
	const ov =
		typeof b?.revision === "number"
			? b
			: asRec(asRec(await service.query("overview", {}, cwd).catch(() => null))?.binding);
	const revision = typeof ov?.revision === "number" ? ov.revision : b && asStr(b.vault) ? 1 : null;
	if (revision === null) return { revision: null as number | null, items: [] as Rec[] };
	const items: Rec[] = [];
	for (let page = 0, offset = 0; page < 4; page += 1) {
		const res = await service.query("reviews", { revision, offset, limit: 25 }, cwd);
		for (const entry of Array.isArray(res) ? res : ((asRec(res)?.items as unknown[]) ?? [])) {
			const rec = asRec(entry);
			if (rec) items.push(rec);
		}
		const next = asRec(res)?.nextOffset;
		if (typeof next !== "number" || next <= offset) break;
		offset = next;
	}
	return { revision, items };
}

async function locateProposal(ctx: NshHostContext, service: KnowledgeReader, id: string, cwdArg?: string) {
	for (const cwd of cwdArg ? [cwdArg] : await allowedRoots(ctx)) {
		const { revision, items } = await fetchReviews(service, cwd).catch(() => ({ revision: null, items: [] }));
		const item = revision !== null ? items.find((e) => asStr(e.id) === id) : undefined;
		const proposalHash = item ? asStr(item.proposalHash) : "";
		if (item && proposalHash && revision !== null) return { cwd, revision, proposalHash, item };
	}
	throw new NshHostError("NOT_FOUND", `Wiki proposal not found: ${id}`);
}

function collectWarnings(rec: Rec): string[] {
	const out = Array.isArray(rec.warnings) ? rec.warnings.map(asStr).filter(Boolean) : [];
	if (rec.expired === true) out.push("Proposal has expired");
	if (rec.targetChanged === true) out.push("Target note changed since proposal was created");
	for (const raw of Array.isArray(rec.sources) ? rec.sources : []) {
		const src = asRec(raw);
		if (src?.changed === true) out.push(`Source note changed: ${normalizePosixTargetPath(src.path)}`);
	}
	if (rec.canApply === false && out.length === 0) out.push("Proposal cannot be applied cleanly");
	return out;
}

async function listProposals(
	ctx: NshHostContext,
	cache: Map<string, string>,
	rawCwd: unknown,
): Promise<KnowledgeProposal[]> {
	const cwdArg = await resolveCwd(ctx, rawCwd);
	const service = ctx.backend.knowledgeRead;
	if (!service) return [];
	const seen = new Set<string>();
	const out: KnowledgeProposal[] = [];
	for (const cwd of cwdArg ? [cwdArg] : await allowedRoots(ctx)) {
		const { revision, items } = await fetchReviews(service, cwd).catch(() => ({ revision: null, items: [] }));
		if (revision === null) continue;
		for (const item of items) {
			const [id, proposalHash] = [asStr(item.id), asStr(item.proposalHash)];
			if (!id || !proposalHash || seen.has(id)) continue;
			seen.add(id);
			const targetPath = normalizePosixTargetPath(item.path ?? item.targetPath);
			const needPrev = !asStr(item.summary) && !asStr(item.rationale);
			const prev = needPrev
				? asRec(
						await service
							.query("previewReview", { revision, id, expectedProposalHash: proposalHash }, cwd)
							.catch(() => null),
					)
				: null;
			const [before, after] = [rawStr(item.before ?? prev?.before), rawStr(item.after ?? prev?.after)];
			const rawSummary =
				asStr(item.summary) ||
				asStr(item.rationale) ||
				asStr(prev?.rationale) ||
				asStr(item.title) ||
				targetPath;
			const diffPreview =
				asStr(item.diffPreview) || (after ? buildUnifiedDiff(targetPath, before, after) : "");
			const modelReviewSummary = modelReviewText(item) ?? (prev ? modelReviewText(prev) : undefined);
			const sourceSessionTitle = asStr(item.sourceSessionTitle) || undefined;
			out.push({
				id,
				proposalHash,
				title: asStr(item.title) || basename(targetPath, ".md") || id,
				targetPath,
				summary: await polishSummary(ctx, cache, id, rawSummary),
				kind: item.kind === "create" || item.kind === "update" ? item.kind : before ? "update" : "create",
				sourceProjectCwd: cwd,
				sourceProjectName: basename(cwd),
				...(sourceSessionTitle ? { sourceSessionTitle } : {}),
				...(modelReviewSummary ? { modelReviewSummary } : {}),
				...(diffPreview ? { diffPreview } : {}),
				createdAt: resolveCreatedAt(item),
				status: item.status === "applied" || item.status === "rejected" ? item.status : "pending",
			});
		}
	}
	return out.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

function rethrowConflict(error: unknown): never {
	if (error instanceof NshHostError) throw error;
	const msg = error instanceof Error ? error.message : String(error);
	if (CONFLICT_RE.test(msg)) throw new NshHostError("CONFLICT", msg);
	throw error;
}

async function previewProposal(
	ctx: NshHostContext,
	rawId: unknown,
	rawCwd: unknown,
): Promise<KnowledgeProposalPreview> {
	const [id, cwdArg] = [assertId(rawId), await resolveCwd(ctx, rawCwd)];
	const service = ctx.backend.knowledgeRead;
	if (!service) throw new NshHostError("SERVICE_UNAVAILABLE", "Knowledge service unavailable");
	const loc = await locateProposal(ctx, service, id, cwdArg);
	const input = { revision: loc.revision, id, expectedProposalHash: loc.proposalHash };
	let prev: Rec | null;
	try {
		prev = asRec(await service.query("previewReview", input, loc.cwd));
	} catch (error) {
		rethrowConflict(error);
	}
	if (!prev) throw new NshHostError("NOT_FOUND", `Wiki proposal preview unavailable: ${id}`);
	const targetPath = normalizePosixTargetPath(prev.path ?? loc.item.path);
	const [proposedMarkdown, currentMarkdown] = [rawStr(prev.after), rawStr(prev.before) || undefined];
	const [modelReviewSummary, warnings] = [modelReviewText(prev), collectWarnings(prev)];
	return {
		id,
		proposalHash: asStr(prev.proposalHash) || loc.proposalHash,
		title: asStr(prev.title) || asStr(loc.item.title) || basename(targetPath, ".md"),
		targetPath,
		diffPreview:
			asStr(prev.diffPreview) || buildUnifiedDiff(targetPath, currentMarkdown ?? "", proposedMarkdown),
		proposedMarkdown,
		...(currentMarkdown ? { currentMarkdown } : {}),
		...(modelReviewSummary ? { modelReviewSummary } : {}),
		...(warnings.length ? { warnings } : {}),
	};
}

async function resolveProposal(
	ctx: NshHostContext,
	rawId: unknown,
	rawDecision: unknown,
	rawOpts: unknown,
): Promise<KnowledgeProposalResolution> {
	const id = assertId(rawId);
	if (rawDecision !== "accept" && rawDecision !== "reject")
		throw new NshHostError("INVALID_ARGS", "Decision must be 'accept' or 'reject'");
	if (rawOpts != null && (typeof rawOpts !== "object" || Array.isArray(rawOpts)))
		throw new NshHostError("INVALID_ARGS", "Invalid proposal resolve options");
	const opts = (rawOpts ?? {}) as ResolveKnowledgeProposalOptions;
	if (rawDecision === "accept" && opts.proposalHash === undefined)
		throw new NshHostError("INVALID_ARGS", "proposalHash is required when accepting a Wiki proposal");
	if (
		opts.proposalHash !== undefined &&
		(typeof opts.proposalHash !== "string" || !opts.proposalHash.trim() || /[\s\0]/.test(opts.proposalHash))
	)
		throw new NshHostError("INVALID_ARGS", "Invalid proposalHash");
	const cwdArg = await resolveCwd(ctx, opts.projectCwd);
	const service = ctx.backend.knowledgeRead;
	if (!service) throw new NshHostError("SERVICE_UNAVAILABLE", "Knowledge service unavailable");
	const loc = await locateProposal(ctx, service, id, cwdArg);
	if (opts.proposalHash && opts.proposalHash !== loc.proposalHash)
		throw new NshHostError("CONFLICT", "Wiki proposal hash mismatch; refresh before resolving");
	const action = rawDecision === "accept" ? "reviewApply" : "reviewReject";
	try {
		const input = { revision: loc.revision, id, expectedProposalHash: loc.proposalHash };
		const res = asRec(await service.act(action, input, loc.cwd));
		const sourceSessionId = asStr(loc.item.sourceSessionId) || asStr(loc.item.sessionId);
		if (sourceSessionId) {
			ctx.telemetry?.recordProposalOutcome(
				sourceSessionId,
				"knowledge",
				rawDecision === "accept" ? "adopted" : "dismissed",
			);
		}
		const targetPath = normalizePosixTargetPath(res?.path ?? loc.item.path);
		return {
			id,
			status: rawDecision === "accept" ? "applied" : "rejected",
			...(targetPath ? { targetPath } : {}),
		};
	} catch (error) {
		rethrowConflict(error);
	}
}

export function createKnowledgeProposalHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const cache = new Map<string, string>();
	return {
		"knowledge.listProposals": (rawCwd) => listProposals(ctx, cache, rawCwd),
		"knowledge.previewProposal": (rawId, rawCwd) => previewProposal(ctx, rawId, rawCwd),
		"knowledge.resolveProposal": (rawId, rawDecision, rawOpts) =>
			resolveProposal(ctx, rawId, rawDecision, rawOpts),
	};
}
