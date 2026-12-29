import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { makeUpstreamKey, UPSTREAM_CACHE_TTL_MS, UpstreamCommitTracker } from "./upstream-tracker";

const tempDirs: string[] = [];
const SHA_1 = "1111111111111111111111111111111111111111";
const SHA_2 = "2222222222222222222222222222222222222222";
const SAFE_DNS = async () => ["140.82.121.6"];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		if (d) await rm(d, { recursive: true, force: true });
	}
});

async function makeTempAgentDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "upstream-tracker-"));
	tempDirs.push(dir);
	return dir;
}

it("serves 24h TTL cache hits with zero network calls and truncates commitMessage <= 120 chars", async () => {
	const agentDir = await makeTempAgentDir();
	const longMsg = `${"a".repeat(180)}\nsecond line ignored`;
	const fetchMock = vi.fn(
		async () =>
			new Response(
				JSON.stringify({
					sha: SHA_1,
					commit: { message: longMsg, committer: { date: "2026-12-28T00:00:00Z" } },
				}),
				{ status: 200, headers: { "content-type": "application/json", etag: '"etag-v1"' } },
			),
	) as unknown as typeof fetch;

	const tracker = new UpstreamCommitTracker(agentDir, { fetchImpl: fetchMock, lookupImpl: SAFE_DNS });
	const t0 = 1_700_000_000_000;
	const first = await tracker.checkCommit({ owner: "OrgA", repo: "Skills", ref: "main" }, { nowMs: t0 });
	expect(first.latestCommitSha).toBe(SHA_1);
	expect(first.fromCache).toBe(false);
	expect(first.etag).toBe('"etag-v1"');
	expect(first.commitMessage?.length).toBeLessThanOrEqual(120);
	expect(fetchMock).toHaveBeenCalledTimes(1);

	const second = await tracker.checkCommit(
		{ owner: "OrgA", repo: "Skills", ref: "main" },
		{ nowMs: t0 + UPSTREAM_CACHE_TTL_MS - 1_000 },
	);
	expect(second.latestCommitSha).toBe(SHA_1);
	expect(second.fromCache).toBe(true);
	expect(second.notModified).toBe(false);
	expect(fetchMock).toHaveBeenCalledTimes(1);

	const persisted = JSON.parse(await readFile(tracker.cachePath, "utf8"));
	expect(persisted.entries[makeUpstreamKey("OrgA", "Skills", "main")].latestCommitSha).toBe(SHA_1);
});

it("sends If-None-Match on expiry/force and renews TTL on 304 Not Modified", async () => {
	const agentDir = await makeTempAgentDir();
	const seenHeaders: Array<string | null> = [];
	let call = 0;
	const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
		call += 1;
		seenHeaders.push(new Headers(init?.headers).get("If-None-Match"));
		if (call === 1) {
			return new Response(JSON.stringify({ sha: SHA_1, commit: { message: "Initial" } }), {
				status: 200,
				headers: { "content-type": "application/json", etag: 'W/"abc123"' },
			});
		}
		return new Response(null, { status: 304, headers: { etag: 'W/"abc123"' } });
	}) as unknown as typeof fetch;

	const tracker = new UpstreamCommitTracker(agentDir, { fetchImpl: fetchMock, lookupImpl: SAFE_DNS });
	const t0 = 1_700_000_000_000;
	await tracker.checkCommit({ owner: "google-deepmind", repo: "science-skills", ref: "main" }, { nowMs: t0 });

	const t1 = t0 + UPSTREAM_CACHE_TTL_MS + 10_000;
	const renewed = await tracker.checkCommit(
		{ owner: "google-deepmind", repo: "science-skills", ref: "main" },
		{ nowMs: t1 },
	);
	expect(seenHeaders).toEqual([null, 'W/"abc123"']);
	expect(renewed.notModified).toBe(true);
	expect(renewed.fromCache).toBe(true);
	expect(renewed.latestCommitSha).toBe(SHA_1);
	expect(fetchMock).toHaveBeenCalledTimes(2);

	const afterRenew = await tracker.checkCommit(
		{ owner: "google-deepmind", repo: "science-skills", ref: "main" },
		{ nowMs: t1 + 60_000 },
	);
	expect(afterRenew.fromCache).toBe(true);
	expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("returns rateLimited: true and degrades gracefully to cached SHA on 403/429 or network error", async () => {
	const agentDir = await makeTempAgentDir();
	let mode: "ok" | "403" | "429" | "net" = "ok";
	const fetchMock = vi.fn(async () => {
		if (mode === "ok") {
			return new Response(JSON.stringify({ sha: SHA_1 }), { status: 200, headers: { etag: '"e1"' } });
		}
		if (mode === "403") return new Response("rate limit", { status: 403 });
		if (mode === "429") return new Response("too many requests", { status: 429 });
		throw new Error("ECONNRESET");
	}) as unknown as typeof fetch;

	const tracker = new UpstreamCommitTracker(agentDir, { fetchImpl: fetchMock, lookupImpl: SAFE_DNS });
	await tracker.checkCommit({ owner: "OrgA", repo: "Repo1", ref: "main" });

	for (const nextMode of ["403", "429", "net"] as const) {
		mode = nextMode;
		const res = await tracker.checkCommit({ owner: "OrgA", repo: "Repo1", ref: "main" }, { force: true });
		expect(res.rateLimited).toBe(true);
		expect(res.latestCommitSha).toBe(SHA_1);
		expect(res.fromCache).toBe(true);
		expect(res.error).toBeTruthy();
	}
});

it("deduplicates multiple entities sharing the same owner/repo@ref into a single request", async () => {
	const agentDir = await makeTempAgentDir();
	const fetchMock = vi.fn(
		async () => new Response(JSON.stringify({ sha: SHA_2 }), { status: 200 }),
	) as unknown as typeof fetch;

	const tracker = new UpstreamCommitTracker(agentDir, { fetchImpl: fetchMock, lookupImpl: SAFE_DNS });
	const results = await tracker.checkMany([
		{ owner: "google-deepmind", repo: "science-skills", ref: "main" },
		{ owner: "Google-DeepMind", repo: "SCIENCE-SKILLS", ref: "main" },
		{ owner: "google-deepmind", repo: "science-skills", ref: "main" },
	]);
	expect(results.size).toBe(1);
	expect(fetchMock).toHaveBeenCalledTimes(1);
	expect(results.get(makeUpstreamKey("google-deepmind", "science-skills", "main"))?.latestCommitSha).toBe(
		SHA_2,
	);
});

it("rejects unsafe targets and symlinked cache path", async () => {
	const agentDir = await makeTempAgentDir();
	const tracker = new UpstreamCommitTracker(agentDir, { lookupImpl: SAFE_DNS });
	await expect(tracker.checkCommit({ owner: "../evil", repo: "repo", ref: "main" })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});

	await mkdir(join(agentDir, "drone", "cache"), { recursive: true });
	await symlink(join(agentDir, "nonexistent-target"), tracker.cachePath);
	await expect(tracker.checkCommit({ owner: "OrgA", repo: "Repo1", ref: "main" })).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
});
