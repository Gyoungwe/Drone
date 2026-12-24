import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	HarnessConfigSnapshot,
	HarnessOverridePayload,
	RsiRegressionGateResult,
} from "@gyoungwe/drone-contracts";
import { afterEach, expect, it, vi } from "vitest";
import {
	applyRsiProposal,
	type RsiOrchestratorDeps,
	type RsiReviewCandidate,
	runRsiAudit,
} from "./rsi-audit-orchestrator";
import { sanitizeRsiId } from "./rsi-audit-store";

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

function makeSnapshot(
	effectiveHash = "hash-v1",
	globalOverride: HarnessOverridePayload = {},
	projectTrusted = true,
): HarnessConfigSnapshot {
	const evap = {
		snipThreshold: 40,
		pruneThreshold: 60,
		summarizeThreshold: 80,
		protectedHeadLines: 20,
		protectedTailLines: 20,
		budgetTokens: 128000,
		protectedTokens: 8000,
	};
	const style = {
		verbosity: "balanced" as const,
		language: "auto" as const,
		includeEvidenceSummary: true,
		customNote: "",
	};
	return {
		effectiveHash,
		builtin: { promptFragments: [], domainAliases: {}, deliveryStyle: style, evaporation: evap },
		globalOverride,
		projectOverride: {},
		effective: {
			promptFragments: [],
			domainAliases: globalOverride.domainAliases ?? {},
			deliveryStyle: style,
			evaporation: evap,
		},
		provenance: {},
		diffs: [],
		projectTrusted,
		projectCwd: null,
		sealStatus: { global: "ok", project: "skipped" },
		validationWarnings: [],
		builtinDomainIds: ["single-cell-omics"],
		evaporationBounds: {
			snipThreshold: { min: 10, max: 90 },
			pruneThreshold: { min: 20, max: 95 },
			summarizeThreshold: { min: 30, max: 99 },
			protectedHeadLines: { min: 1, max: 200 },
			protectedTailLines: { min: 1, max: 200 },
			budgetTokens: { min: 8192, max: 1048576 },
			protectedTokens: { min: 256, max: 65536 },
		},
		history: [],
	};
}

const PASSED_GATE: RsiRegressionGateResult = {
	status: "passed",
	baselinePassed: 40,
	baselineTotal: 40,
	candidatePassed: 41,
	candidateTotal: 41,
	regressions: 0,
	regressedCaseIds: [],
	newFixes: 1,
	fixedCaseIds: ["new-1"],
	promptCharDelta: 0,
	maxAliasesInDomain: 1,
	requiresLayaEval: false,
	layaOnline: false,
	evaluatedAt: new Date().toISOString(),
	durationMs: 10,
	reasons: [],
};

const SECURITY_CANDIDATES: readonly RsiReviewCandidate[] = [
	{
		id: "../escape-id",
		kind: "harness_patch",
		title: "Bad id",
		benefit: "b",
		evidence: [],
		harnessPatch: { scope: "global", baseHash: "hash-v1", patch: {}, unifiedDiff: "" },
	},
	{
		id: "p-harness",
		kind: "harness_patch",
		title: "Alias",
		benefit: "fix",
		evidence: [{ sessionId: "s1 sk-evid1234567890abcd", toolName: "bash" }],
		harnessPatch: {
			scope: "global",
			baseHash: "hash-v1",
			patch: { domainAliases: { "single-cell-omics": ["seurat-v5"] } },
			unifiedDiff: "+token=sk-diffleak1234567890abcd",
		},
	},
	{
		id: "p-skill",
		kind: "skill_draft",
		title: "Skill",
		benefit: "reuse",
		evidence: [],
		skillDraft: {
			slug: "qc-check",
			description: "QC check",
			content: "---\nname: qc-check\ndescription: QC check\n---\n# QC\n",
		},
	},
];

function seedSession(agentDir: string): void {
	const dir = join(agentDir, "sessions");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "s1.jsonl"), JSON.stringify({ role: "user", content: "audit session" }));
}

it("enforces 0700/0600 permissions on pre-existing loose dirs and scrubs persisted proposal fields", async () => {
	const agentDir = makeTempDir("rsi-perm-");
	seedSession(agentDir);
	const auditsRoot = join(agentDir, "drone", "rsi-audits");
	mkdirSync(auditsRoot, { recursive: true, mode: 0o755 });
	if (process.platform !== "win32") chmodSync(auditsRoot, 0o755);

	const report = await runRsiAudit({
		agentDir,
		getHarnessConfig: async () => makeSnapshot("hash-v1"),
		saveHarnessConfig: vi.fn(async () => makeSnapshot("hash-v2")),
		evaluateHarnessPatch: async () => PASSED_GATE,
		verifySkillStatic: async () => ({ ok: true, errors: [] }),
		runReviewAudit: async () => ({ summaryMarkdown: "# Weekly", candidates: SECURITY_CANDIDATES }),
	});
	expect(report.blockedCandidates.some((b) => b.id === "invalid-candidate")).toBe(true);
	const dumped = JSON.stringify(report);
	expect(dumped).not.toContain("sk-diffleak1234567890abcd");
	expect(dumped).not.toContain("sk-evid1234567890abcd");

	if (process.platform !== "win32") {
		const runDir = join(auditsRoot, report.runId);
		expect(statSync(auditsRoot).mode & 0o777).toBe(0o700);
		expect(statSync(runDir).mode & 0o777).toBe(0o700);
		expect(statSync(join(runDir, "proposals")).mode & 0o777).toBe(0o700);
		expect(statSync(join(runDir, "report.json")).mode & 0o777).toBe(0o600);
	}
	for (const badId of ["CON", "nul.txt", "COM1", "__proto__", "constructor", "a..b"]) {
		expect(() => sanitizeRsiId(badId)).toThrow();
	}
});

it("blocks vacuous-truth gate bypass, empty expectedSha256, untrusted projectCwd, and symlinked skill root", async () => {
	const agentDir = makeTempDir("rsi-sec-");
	const outsideDir = makeTempDir("rsi-sec-out-");
	seedSession(agentDir);
	let gateBehavior: "pass" | "vacuous-blocked" = "pass";
	const deps: RsiOrchestratorDeps = {
		agentDir,
		getHarnessConfig: async (cwd) => makeSnapshot("hash-v1", {}, !cwd),
		saveHarnessConfig: vi.fn(async () => makeSnapshot("hash-v2")),
		evaluateHarnessPatch: async () =>
			gateBehavior === "vacuous-blocked"
				? { ...PASSED_GATE, status: "blocked", regressions: 0, reasons: [] }
				: PASSED_GATE,
		verifySkillStatic: async () => ({ ok: true, errors: [] }),
		runReviewAudit: async () => ({ summaryMarkdown: "# Weekly", candidates: SECURITY_CANDIDATES }),
	};

	const report = await runRsiAudit(deps);
	gateBehavior = "vacuous-blocked";
	await expect(
		applyRsiProposal(deps, { runId: report.runId, proposalId: "p-harness" }),
	).rejects.toMatchObject({ code: "REGRESSION_GATE_BLOCKED" });

	await expect(
		applyRsiProposal(deps, { runId: report.runId, proposalId: "p-skill", expectedSha256: "" }),
	).rejects.toMatchObject({ code: "SHA256_MISMATCH" });

	await expect(
		applyRsiProposal(deps, {
			runId: report.runId,
			proposalId: "p-skill",
			targetLayer: "project",
			projectCwd: "../relative-dir",
		}),
	).rejects.toMatchObject({ code: "INVALID_PARAMS" });
	await expect(
		applyRsiProposal(deps, {
			runId: report.runId,
			proposalId: "p-skill",
			targetLayer: "project",
			projectCwd: outsideDir,
		}),
	).rejects.toMatchObject({ code: "PROJECT_UNTRUSTED" });

	symlinkSync(outsideDir, join(agentDir, "skills"), process.platform === "win32" ? "junction" : "dir");
	await expect(applyRsiProposal(deps, { runId: report.runId, proposalId: "p-skill" })).rejects.toThrow(
		/symlink|escape/i,
	);
});
