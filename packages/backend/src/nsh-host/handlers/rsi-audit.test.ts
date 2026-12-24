import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isAllowedMobileRpc } from "../mobile-gateway/policy";
import type { NshHostContext } from "../types";
import { createRsiAuditHandlers } from "./rsi-audit";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const raw = mkdtempSync(join(tmpdir(), prefix));
	const dir = typeof realpathSync.native === "function" ? realpathSync.native(raw) : realpathSync(raw);
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("rsi.* NSH RPC handlers & mobile gateway policy", () => {
	it("blocks rsi.applyProposal, rsi.dismissProposal, and rsi.runAuditNow in mobile-gateway policy", () => {
		for (const mode of ["readonly", "collaborate"] as const) {
			expect(isAllowedMobileRpc(mode, "rsi.applyProposal")).toBe(false);
			expect(isAllowedMobileRpc(mode, "rsi.dismissProposal")).toBe(false);
			expect(isAllowedMobileRpc(mode, "rsi.runAuditNow")).toBe(false);
		}
	});

	it("exposes all 5 rsi.* RPCs and calls groomPreview (never groomApply) during rsi.runAuditNow", async () => {
		const cwd = makeTempDir("rsi-rpc-");
		const agentDir = join(cwd, "agent");
		mkdirSync(agentDir, { recursive: true });
		const groomPreview = vi.fn(async () => ({
			suggestions: [
				{
					id: "g1",
					action: "merge" as const,
					title: "t",
					reason: "r",
					affectedFiles: ["a.md"],
					diff: [],
					baselineHash: "h1",
				},
			],
		}));
		const groomApply = vi.fn();
		const ctx: NshHostContext = {
			backend: {
				memory: { groomPreview, groomApply } as unknown as NonNullable<NshHostContext["backend"]["memory"]>,
			},
			agentDir,
			defaultCwd: cwd,
			workspaceRoots: new Set([cwd]),
			emitEvent: () => undefined,
		};

		const handlers = createRsiAuditHandlers(ctx);
		expect(Object.keys(handlers).sort()).toEqual([
			"rsi.applyProposal",
			"rsi.dismissProposal",
			"rsi.getReport",
			"rsi.listReports",
			"rsi.runAuditNow",
		]);

		const report = (await handlers["rsi.runAuditNow"]?.({ windowDays: 7 })) as {
			runId: string;
			status: string;
			memoryGroom: { totalCount: number; mergeCount: number };
		};
		expect(report.status).toBe("skipped");
		expect(report.memoryGroom).toMatchObject({ totalCount: 1, mergeCount: 1 });
		expect(groomPreview).toHaveBeenCalledTimes(1);
		expect(groomApply).not.toHaveBeenCalled();

		const list = (await handlers["rsi.listReports"]?.({ limit: 10 })) as { runId: string }[];
		expect(list.map((r) => r.runId)).toEqual([report.runId]);

		const fetched = (await handlers["rsi.getReport"]?.(report.runId)) as { runId: string };
		expect(fetched.runId).toBe(report.runId);
	});
});
