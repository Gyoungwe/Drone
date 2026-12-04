import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { makeDeliverFilesTool, PI_BOTS_HANDOFF_QUERY_CHANNEL } from "./index.ts";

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
