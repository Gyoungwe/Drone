import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	FILES_DELIVERED_CHANNEL,
	makeDeliverFilesTool,
	PI_BOTS_HANDOFF_QUERY_CHANNEL,
	PI_BOTS_HANDOFF_VERIFY_CHANNEL,
} from "./index.ts";
import { checkReviewViaPiBots } from "./review-gate.ts";

async function makeSymlinkReviewFixture(content: string, prefix: string) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const realCwd = join(root, "real-project");
	const aliasCwd = join(root, "project-link");
	const analysisDir = join(realCwd, "analysis-results", "run-1");
	await mkdir(analysisDir, { recursive: true });
	await symlink(realCwd, aliasCwd, "dir");
	const aliasReport = join(aliasCwd, "analysis-results", "run-1", "summary.md");
	await writeFile(join(analysisDir, "summary.md"), content);
	return { root, aliasReport, canonicalReport: await realpath(aliasReport) };
}

function registerSignedReview(
	bus: ReturnType<typeof createEventBus>,
	reviewedPath: () => string,
	sha256: string,
	queriedPaths?: string[],
): void {
	bus.on(PI_BOTS_HANDOFF_QUERY_CHANNEL, (raw) => {
		const request = raw as { filePath?: string; reply?: (value: unknown) => void };
		if (request.filePath) queriedPaths?.push(request.filePath);
		request.reply?.({
			found: true,
			filesUnchanged: true,
			signed: true,
			signatureValid: true,
			handoff: {
				id: "handoff-test",
				runId: "run-1",
				botId: "review",
				bundledReview: true,
				verdict: "pass",
				signature: "signature",
				reviewedFiles: [{ path: reviewedPath(), sha256 }],
			},
		});
	});
	bus.on(PI_BOTS_HANDOFF_VERIFY_CHANNEL, (raw) => {
		(raw as { reply?: (value: unknown) => void }).reply?.({ valid: true });
	});
}

describe("makeDeliverFilesTool annotations", () => {
	it("marks deliver_files as read-only and idempotent for pi-core auto-approval", () => {
		const tool = makeDeliverFilesTool();
		expect(tool.annotations).toEqual({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		});
	});

	it("still blocks unreviewed analysis-results deliverables via review-gate when readOnlyHint is true", async () => {
		const dir = await mkdtemp(join(tmpdir(), "deliver-readonly-gate-"));
		try {
			const analysisDir = join(dir, "analysis-results", "run-1");
			await mkdir(analysisDir, { recursive: true });
			const report = join(analysisDir, "summary.md");
			await writeFile(report, "# unreviewed\n");
			const bus = createEventBus();
			bus.on(PI_BOTS_HANDOFF_QUERY_CHANNEL, (raw) => {
				const req = raw as { reply?: (value: unknown) => void };
				req.reply?.({ found: false });
			});
			const tool = makeDeliverFilesTool(bus);
			expect(tool.annotations?.readOnlyHint).toBe(true);
			await expect(
				tool.execute(
					"call-unreviewed",
					{ files: [{ path: "analysis-results/run-1/summary.md" }] },
					undefined,
					undefined,
					{ cwd: dir } as never,
				),
			).rejects.toThrow("no completed review handoff found");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("review gate canonical paths", () => {
	it("matches signed review handoffs through a symlink alias of the project cwd", async () => {
		const fixture = await makeSymlinkReviewFixture("# reviewed report\n", "deliver-canonical-review-");
		try {
			const sha256 = createHash("sha256").update("# reviewed report\n").digest("hex");
			const bus = createEventBus();
			const queriedPaths: string[] = [];
			let reviewedPath = fixture.canonicalReport;
			registerSignedReview(bus, () => reviewedPath, sha256, queriedPaths);

			expect(await checkReviewViaPiBots(bus, [fixture.aliasReport])).toMatchObject({ ok: true });
			expect(new Set(queriedPaths)).toEqual(new Set([resolve(fixture.aliasReport), fixture.canonicalReport]));
			queriedPaths.length = 0;
			reviewedPath = fixture.aliasReport;
			expect(await checkReviewViaPiBots(bus, [fixture.aliasReport])).toMatchObject({ ok: true });
			expect(new Set(queriedPaths)).toEqual(new Set([resolve(fixture.aliasReport), fixture.canonicalReport]));
		} finally {
			await rm(fixture.root, { recursive: true, force: true });
		}
	});

	it("keeps digest verification strict when the signed path uses a symlink alias", async () => {
		const fixture = await makeSymlinkReviewFixture("# changed after review\n", "deliver-alias-digest-");
		try {
			const sha256 = createHash("sha256").update("# reviewed report\n").digest("hex");
			const bus = createEventBus();
			registerSignedReview(bus, () => fixture.aliasReport, sha256);

			expect(await checkReviewViaPiBots(bus, [fixture.aliasReport])).toMatchObject({
				ok: false,
				error: expect.stringContaining("does not match signed review digest"),
			});
		} finally {
			await rm(fixture.root, { recursive: true, force: true });
		}
	});

	it("marks analysis delivery as unverifiedDraft without pass badge when no independent reviewer exists", async () => {
		const fixture = await makeSymlinkReviewFixture("# draft report\n", "deliver-unverified-draft-");
		try {
			const bus = createEventBus();
			const gate = await checkReviewViaPiBots(bus, [fixture.canonicalReport]);
			expect(gate).toEqual({ ok: true, unverifiedDraft: true });
			expect(gate.reviewed).toBeUndefined();

			const tool = makeDeliverFilesTool(bus);
			const res = await tool.execute(
				"c-draft",
				{ files: [{ path: fixture.canonicalReport }] },
				undefined,
				undefined,
				{ cwd: fixture.root } as never,
			);
			const details = res.details as { unverifiedDraft?: boolean; files: Array<{ review?: unknown }> };
			expect(details.unverifiedDraft).toBe(true);
			expect(details.files[0]?.review).toBeUndefined();
			const text = res.content[0]?.type === "text" ? res.content[0].text : "";
			expect(text).toContain("未验证草稿");
		} finally {
			await rm(fixture.root, { recursive: true, force: true });
		}
	});
});

describe("deliver_files event broadcast", () => {
	it("emits drone:files-delivered/v1 with cwd and delivered files on success", async () => {
		const dir = await mkdtemp(join(tmpdir(), "deliver-event-ok-"));
		try {
			const fig = join(dir, "volcano.png");
			await writeFile(fig, "fake-png");
			const bus = createEventBus();
			const emitted: Array<{ cwd: string; files: Array<{ path: string; kind: string }> }> = [];
			bus.on(FILES_DELIVERED_CHANNEL, (payload) => {
				emitted.push(payload as { cwd: string; files: Array<{ path: string; kind: string }> });
			});

			const tool = makeDeliverFilesTool(bus);
			await tool.execute(
				"c-ok",
				{ files: [{ path: "volcano.png", title: "Volcano Plot" }] },
				undefined,
				undefined,
				{ cwd: dir } as never,
			);
			expect(emitted).toHaveLength(1);
			expect(emitted[0]?.cwd).toBe(dir);
			expect(emitted[0]?.files).toHaveLength(1);
			expect(emitted[0]?.files[0]).toMatchObject({ path: fig, kind: "figure" });

			// Without event bus: succeeds cleanly without crashing.
			const noBusTool = makeDeliverFilesTool();
			const res = await noBusTool.execute(
				"c-nobus",
				{ files: [{ path: "volcano.png" }] },
				undefined,
				undefined,
				{ cwd: dir } as never,
			);
			const noBusDetails = res.details as { files: unknown[] };
			expect(noBusDetails.files).toHaveLength(1);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("does not emit drone:files-delivered/v1 when validation or gate fails", async () => {
		const dir = await mkdtemp(join(tmpdir(), "deliver-event-err-"));
		try {
			const bus = createEventBus();
			const emitted: unknown[] = [];
			bus.on(FILES_DELIVERED_CHANNEL, (payload) => emitted.push(payload));

			const tool = makeDeliverFilesTool(bus);
			await expect(
				tool.execute("c-missing", { files: [{ path: "does-not-exist.png" }] }, undefined, undefined, {
					cwd: dir,
				} as never),
			).rejects.toThrow("not found or not a file");
			expect(emitted).toHaveLength(0);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
