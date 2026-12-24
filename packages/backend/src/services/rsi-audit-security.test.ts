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
import { validateSkillDraft } from "./rsi-audit-apply";
import { collectAuditBundle } from "./rsi-audit-collector";
import {
	applyRsiProposal,
	type RsiOrchestratorDeps,
	type RsiReviewCandidate,
	runRsiAudit,
} from "./rsi-audit-orchestrator";
import { scrubRsiValue } from "./rsi-audit-scrub";
import { sanitizeCalibrationSample, sanitizeRsiId } from "./rsi-audit-store";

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

it("blocks Windows reserved slugs, project harness_patch symlink/untrusted/cross-project replay, and scrubs camelCase/DAG/metadata leaks (Carbon R1 #3 & #4)", async () => {
	const agentDir = makeTempDir("rsi-r1-");
	const projA = makeTempDir("rsi-proj-a-");
	const projB = makeTempDir("rsi-proj-b-");
	const symToB = join(agentDir, "sym-to-b");
	symlinkSync(projB, symToB, process.platform === "win32" ? "junction" : "dir");

	const baseDeps: RsiOrchestratorDeps = {
		agentDir,
		getHarnessConfig: async (cwd) => makeSnapshot("hash-v1", {}, cwd === projA),
		saveHarnessConfig: vi.fn(async () => makeSnapshot("hash-v2")),
		evaluateHarnessPatch: async () => PASSED_GATE,
		verifySkillStatic: async () => ({ ok: true, errors: [] }),
	};

	for (const reserved of ["con", "nul", "com1", "lpt9"]) {
		const res = await validateSkillDraft(
			{ slug: reserved, description: "d", content: `---\nname: ${reserved}\ndescription: d\n---\n` },
			baseDeps,
		);
		expect(res.ok).toBe(false);
	}

	mkdirSync(join(agentDir, "sessions"), { recursive: true });
	writeFileSync(join(agentDir, "sessions", "s1.jsonl"), JSON.stringify({ role: "user", content: "ok" }));
	const report = await runRsiAudit({
		...baseDeps,
		runReviewAudit: async () => ({
			summaryMarkdown: "# Weekly",
			candidates: [
				{
					id: "hp-proj",
					kind: "harness_patch",
					title: "Proj patch",
					benefit: "fix",
					evidence: [],
					harnessPatch: {
						scope: "project",
						projectCwd: projA,
						baseHash: "hash-v1",
						patch: {},
						unifiedDiff: "",
					},
				},
			],
		}),
	});
	await expect(
		applyRsiProposal(baseDeps, { runId: report.runId, proposalId: "hp-proj", projectCwd: symToB }),
	).rejects.toThrow(/symlink/i);
	await expect(
		applyRsiProposal(baseDeps, { runId: report.runId, proposalId: "hp-proj", projectCwd: projB }),
	).rejects.toMatchObject({ code: "PROJECT_MISMATCH" });
	await expect(
		applyRsiProposal(
			{ ...baseDeps, getHarnessConfig: async () => makeSnapshot("hash-v1", {}, false) },
			{ runId: report.runId, proposalId: "hp-proj", projectCwd: projA },
		),
	).rejects.toMatchObject({ code: "PROJECT_UNTRUSTED" });
});

it("scrubs camelCase & array secret keys without breaking shared DAG refs, and scrubs calibration metadata & groom reason (Carbon R1 #4)", async () => {
	const agentDir = makeTempDir("rsi-r1-scrub-");
	const sharedArr = ["safe-value"];
	const scrubbed = scrubRsiValue(
		{
			dbPassword: "hunter2",
			openaiApiKey: "short_key_123",
			headers: { cookie: ["sid=secret"], authorization: ["Custom tok"] },
			a: sharedArr,
			b: sharedArr,
		},
		240,
	) as Record<string, unknown>;
	expect(scrubbed.dbPassword).toBe("[REDACTED]");
	expect(scrubbed.openaiApiKey).toBe("[REDACTED]");
	expect(scrubbed.headers).toEqual({ cookie: ["[REDACTED]"], authorization: ["[REDACTED]"] });
	expect(scrubbed.a).toEqual(["safe-value"]);
	expect(scrubbed.b).toEqual(["safe-value"]);

	const cleanSample = sanitizeCalibrationSample(
		{
			id: "s-1",
			question: "bot-dispatch.v1",
			input: { prompt: "ok" },
			expected: { route: "none" },
			addedAt: "2026-12-24 sk-leakedAddedAtToken1234567890",
			sourceRunId: "../evil sk-leakedSourceRunToken1234567890",
		},
		"run-safe-1",
	);
	expect(cleanSample?.sourceRunId).toBe("run-safe-1");
	expect(cleanSample?.addedAt).not.toContain("sk-leakedAddedAtToken1234567890");

	const bundle = await collectAuditBundle({
		agentDir,
		previewMemoryGroom: async () => ({
			supported: false,
			unsupportedReason: "Failed with sk-groomLeak1234567890abcdef",
			suggestions: [],
		}),
	});
	expect(bundle.memoryGroom.unsupportedReason).not.toContain("sk-groomLeak1234567890abcdef");
});
