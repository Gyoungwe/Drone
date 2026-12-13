import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ComputeHostAdapter } from "../../services/compute-adapter";
import { createOpsHandlers } from "./ops";

describe("ops.getJobPage validation and redaction", () => {
	it("rejects empty, non-string, or control-character job IDs and cursors", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "ops-page-"));
		const getLogs = vi.fn(async () => ({
			jobId: "sched-1",
			text: "ok token=sched-secret-fixture https://u:p@host.invalid/x?sig=abc",
			cursor: "2",
			truncated: false,
			at: new Date().toISOString(),
		}));
		const handlers = createOpsHandlers({
			agentDir,
			defaultCwd: agentDir,
			workspaceRoots: new Set([agentDir]),
			backend: {
				computeAdapter: { getLogs } as unknown as ComputeHostAdapter,
			},
			emitEvent: vi.fn(),
		});
		const getJobPage = handlers["ops.getJobPage"];
		if (!getJobPage) throw new Error("Missing ops.getJobPage");
		try {
			await expect(getJobPage(undefined)).rejects.toThrow(/Invalid job id/u);
			await expect(getJobPage("")).rejects.toThrow(/Invalid job id/u);
			await expect(getJobPage("bad\nid")).rejects.toThrow(/Invalid job id/u);
			await expect(getJobPage("sched-1", 123)).rejects.toThrow(/Invalid cursor/u);
			await expect(getJobPage("sched-1", "bad\rcursor")).rejects.toThrow(/Invalid cursor/u);
			await expect(getJobPage("sched-1", "a".repeat(300))).rejects.toThrow(/Invalid cursor/u);

			const page = (await getJobPage("sched-1", "1")) as { text: string; cursor?: string };
			expect(getLogs).toHaveBeenCalledWith("sched-1", "1");
			expect(page.cursor).toBe("2");
			expect(page.text).not.toContain("sched-secret-fixture");
			expect(page.text).not.toContain("u:p@");
			expect(page.text).not.toContain("sig=abc");
		} finally {
			await rm(agentDir, { recursive: true, force: true });
		}
	});
});
