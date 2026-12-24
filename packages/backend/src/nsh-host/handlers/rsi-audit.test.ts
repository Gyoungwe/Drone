import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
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

it("blocks rsi.* write ops and ops.enableScheduleTemplate (including case/whitespace variants) in mobile-gateway policy", () => {
	const blocked = [
		"rsi.applyProposal",
		"rsi.dismissProposal",
		"rsi.runAuditNow",
		"ops.enableScheduleTemplate",
		"RSI.applyProposal",
		" rsi.applyProposal ",
		"OPS.ENABLESCHEDULETEMPLATE",
		"rsi.listReports",
		"rsi.getReport",
		"ops.listScheduleTemplates",
	];
	for (const mode of ["readonly", "collaborate"] as const) {
		for (const method of blocked) {
			expect(isAllowedMobileRpc(mode, method)).toBe(false);
		}
	}
});

it("rejects malformed parameter types on rsi.runAuditNow and rsi.applyProposal", async () => {
	const cwd = makeTempDir("rsi-rpc-bad-");
	const agentDir = join(cwd, "agent");
	mkdirSync(agentDir, { recursive: true });
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		emitEvent: () => undefined,
	};
	const handlers = createRsiAuditHandlers(ctx);
	await expect(handlers["rsi.runAuditNow"]?.({ windowDays: Number.NaN })).rejects.toMatchObject({
		code: "INVALID_PARAMS",
	});
	await expect(
		handlers["rsi.applyProposal"]?.({ runId: "r1", proposalId: "p1", targetLayer: "evil" }),
	).rejects.toMatchObject({ code: "INVALID_PARAMS" });
	await expect(
		handlers["rsi.applyProposal"]?.({ runId: "r1", proposalId: "p1", overwriteExisting: "true" }),
	).rejects.toMatchObject({ code: "INVALID_PARAMS" });
	await expect(
		handlers["rsi.applyProposal"]?.({ runId: "r1", proposalId: "p1", expectedSha256: 123 }),
	).rejects.toMatchObject({ code: "INVALID_PARAMS" });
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
