import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	makeDeliverFilesTool,
	PI_BOTS_HANDOFF_QUERY_CHANNEL,
	PI_BOTS_HANDOFF_VERIFY_CHANNEL,
} from "./index.ts";
import { checkReviewViaPiBots } from "./review-gate.ts";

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
		const root = await mkdtemp(join(tmpdir(), "deliver-canonical-review-"));
		try {
			const realCwd = join(root, "real-project");
			const aliasCwd = join(root, "project-link");
			const analysisDir = join(realCwd, "analysis-results", "run-1");
			await mkdir(analysisDir, { recursive: true });
			await symlink(realCwd, aliasCwd, "dir");
			const aliasReport = join(aliasCwd, "analysis-results", "run-1", "summary.md");
			const realReport = join(analysisDir, "summary.md");
			const content = "# reviewed report\n";
			const sha256 = createHash("sha256").update(content).digest("hex");
			await writeFile(realReport, content);
			const canonicalReport = await realpath(aliasReport);
			const bus = createEventBus();
			let queriedPath: string | undefined;
			bus.on(PI_BOTS_HANDOFF_QUERY_CHANNEL, (raw) => {
				const request = raw as { filePath?: string; reply?: (value: unknown) => void };
				queriedPath = request.filePath;
				request.reply?.({
					found: true,
					filesUnchanged: true,
					signed: true,
					signatureValid: true,
					handoff: {
						id: "handoff-1",
						runId: "run-1",
						botId: "review",
						bundledReview: true,
						verdict: "pass",
						signature: "signature",
						reviewedFiles: [{ path: canonicalReport, sha256 }],
					},
				});
			});
			bus.on(PI_BOTS_HANDOFF_VERIFY_CHANNEL, (raw) => {
				(raw as { reply?: (value: unknown) => void }).reply?.({ valid: true });
			});

			expect(await checkReviewViaPiBots(bus, [aliasReport])).toMatchObject({ ok: true });
			expect(queriedPath).toBe(canonicalReport);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
