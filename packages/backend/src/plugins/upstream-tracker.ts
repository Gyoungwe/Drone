import { lstatSync } from "node:fs";
import { join } from "node:path";
import { JsonStore } from "../json-store";
import { assertNoSymlinkAncestors, sanitizeSecretText } from "../nsh-host/handlers/settings-guards";
import {
	fetchSafeHttpsBuffer,
	isSafeGitRef,
	type SafeFetchOptions,
	safeJsonParse,
} from "../nsh-host/handlers/skills-fetch";
import { NshHostError } from "../nsh-host/types";

export const UPSTREAM_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const [MAX_COMMIT_MSG, SAFE_REPO_SEG_RE, HEX_SHA_40_RE] = [120, /^[A-Za-z0-9_.-]+$/u, /^[0-9a-f]{40}$/iu];

export interface UpstreamCheckCacheEntry {
	readonly key: string;
	readonly etag?: string;
	readonly latestCommitSha: string;
	readonly checkedAt: string;
	readonly expiresAt: number;
	readonly commitDate?: string;
	readonly commitMessage?: string;
}
type UpstreamCacheDoc = {
	readonly schemaVersion: 1;
	readonly entries: Record<string, UpstreamCheckCacheEntry>;
};
export type UpstreamRepoTarget = { readonly owner: string; readonly repo: string; readonly ref?: string };
export type UpstreamCheckOptions = { readonly force?: boolean; readonly nowMs?: number };

export interface UpstreamCommitCheckResult {
	readonly key: string;
	readonly latestCommitSha: string | null;
	readonly etag?: string;
	readonly checkedAt: string;
	readonly commitDate?: string;
	readonly commitMessage?: string;
	readonly fromCache: boolean;
	readonly notModified: boolean;
	readonly rateLimited: boolean;
	readonly error?: string;
}

export const resolveUpstreamCachePath = (agentDir: string): string =>
	join(agentDir, "drone", "cache", "upstream-checks.json");

const isSafeRepoSeg = (seg: string) =>
	SAFE_REPO_SEG_RE.test(seg) && seg !== "." && seg !== ".." && !seg.includes("..");

export const makeUpstreamKey = (owner: string, repo: string, ref = "HEAD"): string =>
	`${owner.trim().toLowerCase()}/${repo.trim().toLowerCase()}@${ref.trim() || "HEAD"}`;

function sanitizeCommitMessage(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const firstLine = raw.split(/\r?\n/u)[0]?.trim() ?? "";
	const cleaned = firstLine ? sanitizeSecretText(firstLine, "").trim() : "";
	if (!cleaned) return undefined;
	return cleaned.length > MAX_COMMIT_MSG ? `${cleaned.slice(0, MAX_COMMIT_MSG - 1)}…` : cleaned;
}

const isRateLimitOrNetworkError = (err: unknown): boolean =>
	err instanceof NshHostError &&
	(err.code === "NETWORK_ERROR" || (err.code === "HTTP_ERROR" && /\b(?:403|429)\b/u.test(err.message)));

const toResult = (
	e: UpstreamCheckCacheEntry,
	fromCache: boolean,
	notModified: boolean,
): UpstreamCommitCheckResult => ({ ...e, fromCache, notModified, rateLimited: false });

function parseCommitEntry(
	key: string,
	owner: string,
	repo: string,
	buf: Buffer,
	etag: string | undefined,
	nowMs: number,
): UpstreamCheckCacheEntry {
	const parsed = safeJsonParse<{
		sha?: unknown;
		commit?: { message?: unknown; committer?: { date?: unknown }; author?: { date?: unknown } };
	}>(buf.toString("utf8"));
	if (typeof parsed.sha !== "string" || !HEX_SHA_40_RE.test(parsed.sha)) {
		throw new NshHostError("INVALID_RESPONSE", `Invalid commit SHA from GitHub for ${owner}/${repo}`);
	}
	const c = parsed.commit;
	const rawDate = c?.committer?.date ?? c?.author?.date;
	const commitDate = typeof rawDate === "string" ? rawDate : undefined;
	const commitMessage = sanitizeCommitMessage(c?.message);
	return {
		key,
		...(etag ? { etag } : {}),
		latestCommitSha: parsed.sha.toLowerCase(),
		checkedAt: new Date(nowMs).toISOString(),
		expiresAt: nowMs + UPSTREAM_CACHE_TTL_MS,
		...(commitDate ? { commitDate } : {}),
		...(commitMessage ? { commitMessage } : {}),
	};
}

function parseCacheDoc(raw: string): UpstreamCacheDoc {
	const p = safeJsonParse<Partial<UpstreamCacheDoc>>(raw);
	const valid =
		p?.schemaVersion === 1 && p.entries && typeof p.entries === "object" && !Array.isArray(p.entries);
	return { schemaVersion: 1, entries: valid && p.entries ? p.entries : {} };
}

export class UpstreamCommitTracker {
	readonly cachePath: string;
	private readonly store: JsonStore<UpstreamCacheDoc>;
	private readonly fetchOpts: SafeFetchOptions;
	private readonly inflight = new Map<string, Promise<UpstreamCommitCheckResult>>();

	constructor(agentDir: string, fetchOpts: SafeFetchOptions = {}) {
		this.cachePath = resolveUpstreamCachePath(agentDir);
		this.fetchOpts = fetchOpts;
		this.store = new JsonStore<UpstreamCacheDoc>({
			path: this.cachePath,
			storageId: "agent-upstream-checks",
			mode: 0o600,
			defaultValue: () => ({ schemaVersion: 1, entries: {} }),
			parse: parseCacheDoc,
		});
	}

	private async assertSafeCachePath(): Promise<void> {
		await assertNoSymlinkAncestors(this.cachePath);
		const st = lstatSync(this.cachePath, { throwIfNoEntry: false });
		if (st && (st.isSymbolicLink() || !st.isFile())) {
			throw new NshHostError("INVALID_PATH", "Refused symlink or non-file at upstream-checks.json");
		}
	}

	private async writeEntry(entry: UpstreamCheckCacheEntry): Promise<void> {
		await this.assertSafeCachePath();
		const doc = await this.store.read();
		await this.store.write({ schemaVersion: 1, entries: { ...doc.entries, [entry.key]: entry } });
	}

	async checkCommit(target: UpstreamRepoTarget, options: UpstreamCheckOptions = {}) {
		const owner = target.owner.trim();
		const repo = target.repo.trim();
		const ref = (target.ref ?? "HEAD").trim() || "HEAD";
		if (!isSafeRepoSeg(owner) || !isSafeRepoSeg(repo) || !isSafeGitRef(ref)) {
			throw new NshHostError("INVALID_ARGS", `Invalid upstream repository target: ${owner}/${repo}@${ref}`);
		}
		const key = makeUpstreamKey(owner, repo, ref);
		const existing = this.inflight.get(key);
		if (existing) return existing;
		const p = this.runCheck({ owner, repo, ref }, key, options).finally(() => this.inflight.delete(key));
		this.inflight.set(key, p);
		return p;
	}

	async checkMany(targets: readonly UpstreamRepoTarget[], options: UpstreamCheckOptions = {}) {
		const unique = new Map<string, UpstreamRepoTarget>();
		for (const t of targets) {
			const ref = (t.ref ?? "HEAD").trim() || "HEAD";
			const key = makeUpstreamKey(t.owner, t.repo, ref);
			if (!unique.has(key)) unique.set(key, { owner: t.owner.trim(), repo: t.repo.trim(), ref });
		}
		const results = new Map<string, UpstreamCommitCheckResult>();
		await Promise.all(
			[...unique.entries()].map(async ([k, t]) => {
				results.set(k, await this.checkCommit(t, options));
			}),
		);
		return results;
	}

	private async runCheck(target: Required<UpstreamRepoTarget>, key: string, options: UpstreamCheckOptions) {
		const nowMs = options.nowMs ?? Date.now();
		const nowIso = new Date(nowMs).toISOString();
		await this.assertSafeCachePath();
		const doc = await this.store.read();
		const cached = Object.hasOwn(doc.entries, key) ? doc.entries[key] : undefined;
		if (!options.force && cached && cached.expiresAt > nowMs) return toResult(cached, true, false);
		const url = `https://api.github.com/repos/${target.owner}/${target.repo}/commits/${encodeURIComponent(target.ref)}`;
		try {
			const res = await fetchSafeHttpsBuffer(url, {
				...this.fetchOpts,
				allowedHosts: ["api.github.com"],
				maxBytes: 512 * 1024,
				accept: "application/vnd.github+json",
				...(cached?.etag ? { ifNoneMatch: cached.etag } : {}),
			});
			if (res.status === 304 && cached) {
				const renewed = {
					...cached,
					etag: res.etag ?? cached.etag,
					checkedAt: nowIso,
					expiresAt: nowMs + UPSTREAM_CACHE_TTL_MS,
				};
				await this.writeEntry(renewed);
				return toResult(renewed, true, true);
			}
			const nextEntry = parseCommitEntry(key, target.owner, target.repo, res.buffer, res.etag, nowMs);
			await this.writeEntry(nextEntry);
			return toResult(nextEntry, false, false);
		} catch (err) {
			return {
				key,
				latestCommitSha: cached?.latestCommitSha ?? null,
				etag: cached?.etag,
				checkedAt: cached?.checkedAt ?? nowIso,
				commitDate: cached?.commitDate,
				commitMessage: cached?.commitMessage,
				fromCache: Boolean(cached),
				notModified: false,
				rateLimited: isRateLimitOrNetworkError(err),
				error: sanitizeSecretText(err instanceof Error ? err.message : String(err), "Upstream check failed"),
			};
		}
	}
}
