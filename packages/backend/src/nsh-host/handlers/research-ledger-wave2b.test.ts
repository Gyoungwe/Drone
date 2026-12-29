import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	DroneEvent,
	ResearchLedgerExportBundleResult,
	ResearchLedgerExtractFromSessionResult,
	ResearchLedgerSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { afterEach, expect, it } from "vitest";
import { isAllowedMobileRpc } from "../mobile-gateway/policy";
import type { NshHostContext } from "../types";
import { createResearchLedgerHandlers } from "./research-ledger";
import { requirePiInquiryLib } from "./research-ledger-actions";

const EXT_ROOTS = [fileURLToPath(new URL("../../../../../extension-packages/node_modules", import.meta.url))];
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeProject() {
	const root = mkdtempSync(join(tmpdir(), "drone-ledger-w2b-"));
	tempDirs.push(root);
	const projectDir = join(root, "study-w2b");
	const agentDir = join(root, "agent");
	mkdirSync(join(projectDir, "00_raw_data"), { recursive: true });
	mkdirSync(join(projectDir, "analysis"), { recursive: true });
	mkdirSync(join(projectDir, "results"), { recursive: true });
	mkdirSync(join(projectDir, "figs"), { recursive: true });
	mkdirSync(join(agentDir, "sessions", "study"), { recursive: true });
	writeFileSync(join(projectDir, "00_raw_data", "metadata.csv"), "sample,group\ns1,ctrl\ns2,treat\n");
	writeFileSync(join(projectDir, "analysis", "deseq2.R"), "cat('log2FC=1.85, padj=0.002\\n')\n");
	writeFileSync(join(projectDir, "results", "deg.csv"), "gene,log2FC,padj\nTP53,1.85,0.002\n");
	writeFileSync(
		join(projectDir, "figs", "volcano.png"),
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
	);
	return { root, projectDir: realpathSync.native(projectDir), agentDir: realpathSync.native(agentDir) };
}

function makeCtx(
	projectDir: string,
	agentDir: string,
	options: {
		trusted?: boolean;
		events?: DroneEvent[];
		sessions?: Partial<NonNullable<NshHostContext["backend"]["sessions"]>>;
	} = {},
): NshHostContext {
	const trusted = options.trusted ?? true;
	return {
		backend: {
			projectTrust: {
				read: () => ({ trusted, decision: trusted, protectedResources: false }),
			} as unknown as NonNullable<NshHostContext["backend"]["projectTrust"]>,
			...(options.sessions
				? { sessions: options.sessions as NonNullable<NshHostContext["backend"]["sessions"]> }
				: {}),
		},
		extensionRoots: EXT_ROOTS,
		agentDir,
		defaultCwd: projectDir,
		workspaceRoots: new Set([projectDir]),
		emitEvent: (ev) => options.events?.push(ev),
	};
}

function extractZip(zipPath: string, extractDir: string): void {
	if (process.platform === "win32") {
		mkdirSync(extractDir, { recursive: true });
		execFileSync("tar", ["-xf", zipPath, "-C", extractDir], { encoding: "utf8" });
		return;
	}
	execFileSync("unzip", ["-q", "-o", zipPath, "-d", extractDir], { encoding: "utf8" });
}

async function seedScopedFindingF001(projectDir: string) {
	const lib = await requirePiInquiryLib(EXT_ROOTS);
	const now = "2026-12-29T00:00:00Z";
	const { trackedFiles } = await lib.collectTrackedDigests(
		projectDir,
		[
			{ path: "results/deg.csv", role: "table_output" },
			{ path: "figs/volcano.png", role: "figure" },
		],
		now,
	);
	await lib.mutateResearchLedger(projectDir, (cur) => ({
		ledger: {
			...cur,
			schemaVersion: 2,
			currentVerdict: "signal_detected",
			findings: [
				{
					id: "F001",
					claim: "TP53 upregulated in treated cohort",
					verdictClass: "supported",
					statisticalSummary: "log2FC=1.85, padj=0.002",
					scriptPaths: ["analysis/deseq2.R"],
					figurePaths: ["figs/volcano.png"],
					citations: [],
					createdAt: now,
					origin: "agent",
					trackedFiles,
					scopeStamp: lib.createFindingScopeStamp(cur.activeScope, now),
					facts: {
						execution: "passed",
						artifact: "verified",
						domainCheck: "signal",
						explanation: "caveated",
					},
				},
			],
		},
		result: true,
	}));
}

function buildSampleSessionEntries(projectDir: string) {
	return [
		{ type: "session", id: "sess-1", cwd: projectDir },
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "Rscript analysis/deseq2.R" } },
					{ type: "toolCall", id: "tc-2", name: "deliver_files", arguments: {} },
					{ type: "toolCall", id: "tc-3", name: "literature_fulltext", arguments: {} },
					{ type: "toolCall", id: "tc-4", name: "subagent", arguments: {} },
				],
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "tc-1",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: "Wrote results/deg.csv with log2FC=1.85, padj=0.002" }],
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "tc-2",
				toolName: "deliver_files",
				isError: false,
				details: { files: [{ relativePath: "figs/volcano.png", kind: "figure" }] },
				content: "Delivered figs/volcano.png",
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "tc-3",
				toolName: "literature_fulltext",
				isError: false,
				content: "Study PMID: 38123456 and doi:10.1038/s41586-026-00001-1 confirm TP53 regulation.",
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "tc-4",
				toolName: "subagent",
				isError: false,
				details: {
					handoffId: "ho-1",
					scientificVerdict: "signal_detected",
					summary: "Permutation check passed for TP53 signature",
					artifacts: ["figs/volcano.png"],
					nullComparison: {
						independentUnit: "n=6 donors",
						method: "label_permutation",
						permutations: 100,
						empiricalP: 0.01,
						passed: true,
					},
				},
				content: "done",
			},
		},
	];
}

it("T3: evaluates dual-axis freshness, invalidates human reviews on drift/file change, waives & re-triggers on v3", async () => {
	const { projectDir, agentDir } = makeProject();
	const events: DroneEvent[] = [];
	const handlers = createResearchLedgerHandlers(makeCtx(projectDir, agentDir, { events }));

	const scopedV1 = (await handlers["researchLedger.setScope"]?.({
		projectDir,
		cohortLabel: "Full cohort (n=20)",
		comparisonSpec: "Treat vs Ctrl",
	})) as ResearchLedgerSnapshot;
	expect(scopedV1.activeScope?.scopeVersion).toBe(1);
	expect(events.some((e) => e.type === "research_ledger_updated")).toBe(true);

	await seedScopedFindingF001(projectDir);
	const initial = (await handlers["researchLedger.get"]?.({ projectDir })) as ResearchLedgerSnapshot;
	expect(initial.freshnessByFindingId?.F001?.fileFreshness).toBe("fresh");
	expect(initial.freshnessByFindingId?.F001?.scopeStatus).toBe("aligned");
	expect(initial.pendingScopeChange).toBeNull();

	const reviewed = (await handlers["researchLedger.updateHumanReview"]?.({
		projectDir,
		findingId: "F001",
		dataVerified: true,
		interpretationEndorsed: true,
		note: "Verified volcano plot",
	})) as ResearchLedgerSnapshot;
	expect(reviewed.humanReviewValidityByFindingId?.F001).toBe("current");

	writeFileSync(
		join(projectDir, "00_raw_data", "metadata.csv"),
		"sample,group\ns1,ctrl\ns2,treat\ns3,treat\n",
	);
	const diskDrift = (await handlers["researchLedger.get"]?.({ projectDir })) as ResearchLedgerSnapshot;
	expect(diskDrift.pendingScopeChange?.changedFiles).toContain("00_raw_data/metadata.csv");
	expect(diskDrift.freshnessByFindingId?.F001?.fileFreshness).toBe("fresh");
	expect(diskDrift.freshnessByFindingId?.F001?.scopeStatus).toBe("scope_drift");
	expect(diskDrift.humanReviewValidityByFindingId?.F001).toBe("needs_recheck_scope");

	await handlers["researchLedger.setScope"]?.({ projectDir, cohortLabel: "Paired cohort (n=30)" });
	const waived = (await handlers["researchLedger.waiveScopeDrift"]?.({
		projectDir,
		findingId: "F001",
		reason: "Qualitative direction unchanged",
	})) as ResearchLedgerSnapshot;
	expect(waived.freshnessByFindingId?.F001?.scopeStatus).toBe("waived");
	expect(waived.findings[0]?.scopeWaiver?.waivedBy).toBe("human");

	await handlers["researchLedger.setScope"]?.({ projectDir, cohortLabel: "Validation cohort (n=50)" });
	writeFileSync(join(projectDir, "results", "deg.csv"), "gene,log2FC,padj\nTP53,0.40,0.22\n");
	const bothDrifted = (await handlers["researchLedger.get"]?.({ projectDir })) as ResearchLedgerSnapshot;
	expect(bothDrifted.freshnessByFindingId?.F001?.fileFreshness).toBe("stale_file");
	expect(bothDrifted.freshnessByFindingId?.F001?.scopeStatus).toBe("scope_drift");
	expect(bothDrifted.humanReviewValidityByFindingId?.F001).toBe("needs_recheck_both");
});

it("exports REPORT.md and provenance.json with four facts, activeScope, freshness, and invalidated human review warnings", async () => {
	const { root, projectDir, agentDir } = makeProject();
	const handlers = createResearchLedgerHandlers(makeCtx(projectDir, agentDir));
	await handlers["researchLedger.setScope"]?.({ projectDir, cohortLabel: "Cohort v1" });
	await seedScopedFindingF001(projectDir);
	await handlers["researchLedger.updateHumanReview"]?.({
		projectDir,
		findingId: "F001",
		dataVerified: true,
		interpretationEndorsed: true,
	});
	await handlers["researchLedger.setScope"]?.({ projectDir, cohortLabel: "Cohort v2" });
	writeFileSync(join(projectDir, "results", "deg.csv"), "gene,log2FC,padj\nTP53,0.40,0.22\n");

	const exported = (await handlers["researchLedger.exportBundle"]?.({
		projectDir,
		includeScripts: true,
		includeFigures: true,
	})) as ResearchLedgerExportBundleResult;
	const outDir = join(root, "bundle-out");
	extractZip(exported.zipPath, outDir);
	const report = readFileSync(join(outDir, "REPORT.md"), "utf8");
	expect(report).toContain("Active Research Scope**: v2 — Cohort v2");
	expect(report).toContain("exec:passed, art:verified, domain:signal, expl:caveated");
	expect(report).toContain("file:stale_file; scope:scope_drift");
	expect(report).toContain("INVALIDATED (needs_recheck_both)");
	expect(report).toContain("[NEEDS RECHECK]");
	expect(report).not.toContain("Data verified [current]");

	const prov = JSON.parse(readFileSync(join(outDir, "provenance.json"), "utf8")) as {
		ledgerSchemaVersion: number;
		activeScope?: { scopeVersion: number };
		freshnessSummary: {
			staleOrMissingFiles: number;
			scopeDriftFindings: number;
			invalidatedHumanReviews: number;
		};
	};
	expect(prov.ledgerSchemaVersion).toBe(2);
	expect(prov.activeScope?.scopeVersion).toBe(2);
	expect(prov.freshnessSummary).toMatchObject({
		staleOrMissingFiles: 1,
		scopeDriftFindings: 1,
		invalidatedHumanReviews: 1,
	});
});

it("T5: enforces trusted project boundary and mobile gateway restrictions on human-only RPCs", async () => {
	const { projectDir, agentDir } = makeProject();
	const untrustedHandlers = createResearchLedgerHandlers(makeCtx(projectDir, agentDir, { trusted: false }));
	for (const [method, params] of [
		["researchLedger.setScope", { projectDir, cohortLabel: "X" }],
		["researchLedger.updateHumanReview", { projectDir, findingId: "F001", dataVerified: true }],
		["researchLedger.waiveScopeDrift", { projectDir, findingId: "F001", reason: "ok" }],
		["researchLedger.extractFromSession", { projectDir, sessionId: "s1" }],
	] as const) {
		await expect(untrustedHandlers[method]?.(params)).rejects.toMatchObject({ code: "PROJECT_UNTRUSTED" });
		expect(isAllowedMobileRpc("readonly", method)).toBe(false);
		expect(isAllowedMobileRpc("collaborate", method)).toBe(false);
	}
});

it("T7: deterministically extracts artifacts, scripts, citations & subagent verdicts with idempotency, byte cap & containment", async () => {
	const { root, projectDir, agentDir } = makeProject();
	const entries = buildSampleSessionEntries(projectDir);
	const sessionFile = join(agentDir, "sessions", "study", "sess-1.jsonl");
	writeFileSync(sessionFile, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

	const hugeFile = join(agentDir, "sessions", "study", "sess-huge.jsonl");
	const pad = `${JSON.stringify({ type: "message", message: { role: "user", content: "x".repeat(4096) } })}\n`;
	writeFileSync(
		hugeFile,
		`${pad.repeat(2200)}${JSON.stringify(entries[1])}\n${JSON.stringify(entries[2])}\n`,
	);

	const otherProject = join(root, "other-proj");
	mkdirSync(otherProject, { recursive: true });
	const symSession = join(agentDir, "sessions", "study", "sym.jsonl");
	symlinkSync(sessionFile, symSession);

	const metas = new Map([
		["sess-1", { sessionId: "sess-1", cwd: projectDir, sessionFile, createdAt: 1 }],
		["sess-huge", { sessionId: "sess-huge", cwd: projectDir, sessionFile: hugeFile, createdAt: 1 }],
		["sess-other", { sessionId: "sess-other", cwd: otherProject, sessionFile, createdAt: 1 }],
		["sess-sym", { sessionId: "sess-sym", cwd: projectDir, sessionFile: symSession, createdAt: 1 }],
	]);
	const events: DroneEvent[] = [];
	const handlers = createResearchLedgerHandlers(
		makeCtx(projectDir, agentDir, {
			events,
			sessions: {
				findSessionMeta: async (id) => metas.get(id) as never,
				listAllSessions: async () => [...metas.values()] as never,
			},
		}),
	);

	const started = Date.now();
	const first = (await handlers["researchLedger.extractFromSession"]?.({
		projectDir,
		sessionId: "sess-1",
	})) as ResearchLedgerExtractFromSessionResult;
	expect(Date.now() - started).toBeLessThan(3000);
	expect(first).toMatchObject({
		truncated: false,
		extractedFindings: 2,
		extractedCount: 2,
		extractedCitations: 2,
	});
	expect(first.snapshot.currentVerdict).toBe("signal_detected");
	expect(first.snapshot.findings.every((f) => f.origin === "session_extract")).toBe(true);
	expect(first.snapshot.findings.some((f) => f.facts?.domainCheck === "signal")).toBe(true);
	expect(first.snapshot.findings.some((f) => f.facts?.artifact === "verified")).toBe(true);
	expect(events.some((e) => e.type === "research_ledger_updated")).toBe(true);

	const second = (await handlers["researchLedger.extractFromSession"]?.({
		projectDir,
		sessionId: "sess-1",
	})) as ResearchLedgerExtractFromSessionResult;
	expect(second.extractedFindings).toBe(0);
	expect(second.snapshot.findings).toHaveLength(2);

	const hugeRes = (await handlers["researchLedger.extractFromSession"]?.({
		projectDir,
		sessionId: "sess-huge",
	})) as ResearchLedgerExtractFromSessionResult;
	expect(hugeRes).toMatchObject({ truncated: true, extractedFindings: 1 });

	await expect(
		handlers["researchLedger.extractFromSession"]?.({ projectDir, sessionId: "sess-other" }),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
	await expect(
		handlers["researchLedger.extractFromSession"]?.({ projectDir, sessionId: "sess-sym" }),
	).rejects.toMatchObject({ code: "INVALID_PATH" });
});
