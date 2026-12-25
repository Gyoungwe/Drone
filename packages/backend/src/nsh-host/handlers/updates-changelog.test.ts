import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fetchAllowlistedBytes } from "../nsh-updater";
import { NshHostError } from "../types";
import {
	fetchChangelogEntries,
	MAX_CHANGELOG_BYTES,
	notesSince,
	parseChangelogPayload,
	resolveChangelogCachePath,
	sanitizeChangelogMarkdown,
} from "./updates-changelog";

it("T4: reports byte progress, enforces stallTimeoutMs, and supports AbortSignal cancellation", async () => {
	const progress: Array<[number, number | null]> = [];
	const okFetch = async (): Promise<Response> =>
		new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new Uint8Array([1, 2, 3, 4]));
					controller.enqueue(new Uint8Array([5, 6, 7, 8]));
					controller.close();
				},
			}),
			{ status: 200, headers: { "content-length": "8" } },
		);
	const okBytes = await fetchAllowlistedBytes(
		"https://github.com/Gyoungwe/Drone/releases/latest/download/a.bin",
		{
			fetchImpl: okFetch,
			stallTimeoutMs: 500,
			onProgress: (loaded, total) => progress.push([loaded, total]),
		},
	);
	expect(okBytes.byteLength).toBe(8);
	expect(progress).toEqual([
		[4, 8],
		[8, 8],
	]);

	let cancelled = false;
	const stalledFetch = async (): Promise<Response> =>
		new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new Uint8Array([1, 2]));
				},
				cancel() {
					cancelled = true;
				},
			}),
			{ status: 200 },
		);
	await expect(
		fetchAllowlistedBytes("https://github.com/Gyoungwe/Drone/releases/latest/download/stalled.bin", {
			fetchImpl: stalledFetch,
			timeoutMs: 5_000,
			stallTimeoutMs: 80,
		}),
	).rejects.toMatchObject({ code: "UPDATE_STALL_TIMEOUT" });
	expect(cancelled).toBe(true);
});

it("T4: aborts in-flight download cleanly when external AbortSignal fires", async () => {
	const ac = new AbortController();
	const hangFetch = async (_url: string, init?: RequestInit): Promise<Response> =>
		new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new Uint8Array([9]));
					init?.signal?.addEventListener("abort", () => {
						try {
							controller.error(new DOMException("Aborted", "AbortError"));
						} catch {
							// Stream may already be closed.
						}
					});
				},
			}),
			{ status: 200 },
		);
	setTimeout(() => ac.abort(), 40);
	await expect(
		fetchAllowlistedBytes("https://github.com/Gyoungwe/Drone/releases/latest/download/abort.bin", {
			fetchImpl: hangFetch,
			timeoutMs: 5_000,
			stallTimeoutMs: 5_000,
			signal: ac.signal,
		}),
	).rejects.toBeInstanceOf(NshHostError);
});

it("T4: idempotently strips XSS HTML, nested tags, non-https links, proto pollution, and >256KiB payloads", () => {
	const malicious = [
		"### 更新",
		'<script>alert("xss")</script>',
		"<<script>script>alert(1)</</script>script>",
		'<img src=x onerror="alert(1)">',
		'<iframe src="https://evil.test"></iframe>',
		"[Click evil](javascript:alert(1))",
		"[Read local](file:///etc/passwd)",
		"[Data link](data:text/html,<h1>hi</h1>)",
		"[Safe docs](https://github.com/Gyoungwe/Drone)",
	].join("\n");

	const once = sanitizeChangelogMarkdown(malicious);
	expect(sanitizeChangelogMarkdown(once)).toBe(once);
	expect(once).not.toContain("<script");
	expect(once).not.toContain("<img");
	expect(once).not.toContain("<iframe");
	expect(once).not.toContain("javascript:");
	expect(once).not.toContain("file:");
	expect(once).not.toContain("data:");
	expect(once).toContain("Click evil");
	expect(once).toContain("[Safe docs](https://github.com/Gyoungwe/Drone)");

	const protoPayload = '{"entries":[{"version":"0.43.1","__proto__":{"polluted":true},"notesZh":"ok"}]}';
	expect(parseChangelogPayload(protoPayload, "stable")).toHaveLength(1);
	expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

	const huge = JSON.stringify({
		entries: [{ version: "0.43.1", notesZh: "a".repeat(MAX_CHANGELOG_BYTES + 1024) }],
	});
	expect(parseChangelogPayload(huge, "stable")).toEqual([]);
});

it("T4: merges notesSince descending for stable semver and folds rolling updates beyond 10, with 0600 cache fallback", async ({
	onTestFinished,
}) => {
	const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "drone-u2-changelog-")));
	onTestFinished(() => rmSync(tmp, { recursive: true, force: true }));

	const stableEntries = parseChangelogPayload(
		JSON.stringify({
			entries: [
				{ version: "0.43.1", publishedAt: "2026-12-20T00:00:00Z", notesZh: "- 修复 A", notesEn: "- Fix A" },
				{ version: "0.43.3", publishedAt: "2026-12-25T00:00:00Z", notesZh: "- 特性 C", notesEn: "- Feat C" },
				{ version: "0.43.2", publishedAt: "2026-12-22T00:00:00Z", notesZh: "- 特性 B", notesEn: "- Feat B" },
				{ version: "0.43.0", publishedAt: "2026-12-10T00:00:00Z", notesZh: "- 旧版", notesEn: "- Old" },
			],
		}),
		"stable",
	);
	const mergedStable = notesSince(stableEntries, "0.43.0", 0, "0.43.3", 0, "stable", "zh");
	expect(mergedStable.entries.map((e) => e.version)).toEqual(["0.43.3", "0.43.2", "0.43.1"]);
	expect(mergedStable.markdown.indexOf("v0.43.3")).toBeLessThan(mergedStable.markdown.indexOf("v0.43.2"));
	expect(mergedStable.markdown).not.toContain("v0.43.0");

	const rollingEntries = parseChangelogPayload(
		JSON.stringify({
			entries: Array.from({ length: 13 }, (_, idx) => ({
				version: "0.43.0",
				seq: 100 + idx + 1,
				publishedAt: "2026-12-25T00:00:00Z",
				notesZh: `- 推送 ${idx + 1}`,
				notesEn: `- Push ${idx + 1}`,
			})),
		}),
		"rolling",
	);
	const mergedRolling = notesSince(rollingEntries, "0.43.0", 100, "0.43.0", 113, "rolling", "zh");
	expect(mergedRolling.entries).toHaveLength(10);
	expect(mergedRolling.entries[0]?.seq).toBe(113);
	expect(mergedRolling.markdown).toContain("以及更早的 3 次滚动更新");

	const payload = JSON.stringify({
		entries: [
			{
				version: "0.43.5",
				publishedAt: "2026-12-25T00:00:00Z",
				notesZh: "- 离线缓存测试",
				notesEn: "- Cache test",
			},
		],
	});
	const fetched = await fetchChangelogEntries({
		slotsDir: tmp,
		channel: "stable",
		env: {},
		fetchImpl: async () => new Response(payload, { status: 200 }),
	});
	expect(fetched).toHaveLength(1);
	if (process.platform !== "win32") {
		expect(statSync(resolveChangelogCachePath(tmp, "stable")).mode & 0o777).toBe(0o600);
	}
	const offline = await fetchChangelogEntries({
		slotsDir: tmp,
		channel: "stable",
		env: {},
		fetchImpl: async () => {
			throw new Error("offline");
		},
	});
	expect(offline[0]?.notesZh).toContain("离线缓存测试");
});
