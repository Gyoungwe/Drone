import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { collectAuditBundle, RSI_MAX_BUNDLE_BYTES, serializeAuditBundle } from "./rsi-audit-collector";
import { scrubRsiMarkdown, scrubRsiText, scrubRsiValue } from "./rsi-audit-scrub";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const raw = mkdtempSync(join(tmpdir(), prefix));
	const dir = typeof realpathSync.native === "function" ? realpathSync.native(raw) : realpathSync(raw);
	tempDirs.push(dir);
	return dir;
}

function linkDirCrossPlatform(targetDir: string, linkPath: string): void {
	symlinkSync(targetDir, linkPath, process.platform === "win32" ? "junction" : "dir");
}

function seedTelemetry(agentDir: string, nowIso: string): void {
	const teleDir = join(agentDir, "drone", "session-telemetry");
	mkdirSync(teleDir, { recursive: true });
	writeFileSync(
		join(teleDir, "sess-1.json"),
		JSON.stringify({
			version: 1,
			sessionId: "sess-1",
			title: "RNA-seq",
			createdAt: nowIso,
			updatedAt: nowIso,
			routing: {
				totalTurns: 2,
				evaluatedTurns: 2,
				hits: 1,
				misses: 1,
				unverified: 0,
				accuracy: 0.5,
				fallbackCount: 0,
				turns: [
					{
						turnIndex: 1,
						timestamp: nowIso,
						engine: "laya-local",
						predictedDomains: ["single-cell-omics"],
						confidence: 0.92,
						fallbackToRules: false,
						actualTools: [],
						actualSkills: [],
						matchVerdict: "miss",
						manualVerdict: "miss",
						manualNote: `wrong route for ${homedir()}/patient_X/counts.tsv with sk-test1234567890abcdef`,
					},
				],
			},
			tools: {
				totalCalls: 5,
				succeededCalls: 3,
				failedCalls: 2,
				byTool: [{ name: "deseq_tool", source: "extension", calls: 5, failures: 2, avgDurationMs: 120 }],
			},
			skills: { totalReads: 0, uniqueCount: 0, bySkill: [] },
			memory: {
				recallTriggers: 0,
				recalledItems: 0,
				proposalTriggers: 0,
				adoptedCount: 0,
				dismissedCount: 0,
			},
			knowledge: {
				recallTriggers: 0,
				recalledNotes: 0,
				wikiProposalTriggers: 0,
				adoptedCount: 0,
				dismissedCount: 0,
			},
			confirmations: { totalPrompts: 0, byKind: {}, approvedCount: 0, rejectedCount: 0 },
			usage: {
				requests: 2,
				totalTokens: 65000,
				inputTokens: 60000,
				outputTokens: 5000,
				cacheReadTokens: 0,
				cacheHitRate: 0,
				costUsd: 0.2,
			},
		}),
	);
}

function seedAnomaliesFixture(agentDir: string, projectRoot: string): void {
	seedTelemetry(agentDir, new Date().toISOString());
	const sessionsDir = join(agentDir, "sessions");
	mkdirSync(sessionsDir, { recursive: true });
	const pem =
		"-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ==\n-----END PRIVATE KEY-----";
	writeFileSync(
		join(sessionsDir, "sess-1.jsonl"),
		[
			JSON.stringify({ role: "user", content: "继续" }),
			JSON.stringify({
				role: "toolResult",
				toolName: "deseq_tool",
				isError: true,
				content: `Schema error: Bearer secret_bearer_token_99999 at ${projectRoot}/data.csv ghp_abcdefghijklmnop1234`,
			}),
			JSON.stringify({
				role: "toolResult",
				toolName: "deseq_tool",
				isError: true,
				content: `Schema error again: ${pem} ${homedir()}/patient_X/secret.fastq`,
			}),
			JSON.stringify({ type: "compaction" }),
			JSON.stringify({
				role: "toolResult",
				toolName: "read_file",
				isError: false,
				content: "re-read [truncated 5000 chars]",
			}),
			JSON.stringify({ role: "assistant", usage: { totalTokens: 72000 } }),
		].join("\n"),
	);
	const outsideDir = join(projectRoot, "outside-sessions");
	mkdirSync(outsideDir, { recursive: true });
	writeFileSync(
		join(outsideDir, "escaped.jsonl"),
		JSON.stringify({ role: "user", content: "OUTSIDE_SECRET_TOKEN" }),
	);
	linkDirCrossPlatform(outsideDir, join(sessionsDir, "linked-sub"));
	seedCorpusAndBotRuns(agentDir);
}

function seedCorpusAndBotRuns(agentDir: string): void {
	const corpusDir = join(agentDir, "drone", "decision-corpus");
	mkdirSync(corpusDir, { recursive: true });
	writeFileSync(
		join(corpusDir, "bot-dispatch.v1.jsonl"),
		JSON.stringify({
			traceId: "trace-1",
			rawMinConfidence: 0.91,
			jev: { source: "model" },
			outcome: { userAction: "overridden" },
		}),
	);
	const botsDir = join(agentDir, "pi-bots");
	mkdirSync(botsDir, { recursive: true });
	writeFileSync(
		join(botsDir, "runs.json"),
		JSON.stringify({
			runs: [
				{
					runId: "run-stall",
					to: "analysis",
					stepCount: 7,
					stallAborted: true,
					stallReason: "5 consecutive errors",
				},
				{
					runId: "run-ok",
					to: "review",
					handoff: { report: { verdict: "pass", summary: "Verified DESeq2" } },
				},
			],
		}),
	);
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("short-circuits empty week with emptyWeek: true", async () => {
	const agentDir = makeTempDir("rsi-empty-");
	const bundle = await collectAuditBundle({ agentDir });
	expect(bundle.emptyWeek).toBe(true);
	expect(bundle.health.scannedSessions).toBe(0);
});

it("detects all 5 anomalies, scrubs secrets & paths, caps bundle <= 32 KiB, and skips symlinks", async () => {
	const agentDir = makeTempDir("rsi-col-");
	const projectRoot = makeTempDir("rsi-proj-");
	seedAnomaliesFixture(agentDir, projectRoot);
	const previewMemoryGroom = vi.fn(async () => ({
		supported: true,
		suggestions: [{ action: "merge" }, { action: "supersede" }, { action: "compress" }, { action: "merge" }],
	}));

	const bundle = await collectAuditBundle({ agentDir, projectRoots: [projectRoot], previewMemoryGroom });
	expect(bundle.emptyWeek).toBe(false);
	expect(bundle.anomalies.repeatedToolErrors.length).toBeGreaterThanOrEqual(2);
	expect(bundle.anomalies.shortUtteranceMisroutes).toHaveLength(1);
	expect(bundle.anomalies.compactionReworks).toHaveLength(1);
	expect(bundle.anomalies.tokenSpikes).toHaveLength(1);
	expect(bundle.anomalies.manualOverrides.length).toBeGreaterThanOrEqual(2);
	expect(bundle.decisionCorpusStats.highConfOverrides).toBe(1);
	expect(bundle.verifiedPassRuns).toHaveLength(1);
	expect(bundle.memoryGroom).toEqual({
		supported: true,
		totalCount: 4,
		mergeCount: 2,
		supersedeCount: 1,
		compressCount: 1,
	});
	expect(previewMemoryGroom).toHaveBeenCalledTimes(1);

	const serialized = serializeAuditBundle(bundle);
	expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(RSI_MAX_BUNDLE_BYTES);
	for (const forbidden of [
		"sk-test1234567890abcdef",
		"ghp_abcdefghijklmnop1234",
		"secret_bearer_token_99999",
		"BEGIN PRIVATE KEY",
		homedir(),
		"OUTSIDE_SECRET_TOKEN",
	]) {
		expect(serialized).not.toContain(forbidden);
	}
});

it("enforces <= 32 KiB bundle cap even with oversized anomaly lists", () => {
	const bigErrors = Array.from({ length: 300 }, (_, i) => ({
		sessionId: `sess-${i}`,
		turnIndex: i,
		toolName: "huge_tool",
		count: 3,
		errorSignature: "x".repeat(250),
	}));
	const json = serializeAuditBundle({
		version: 1,
		generatedAt: new Date().toISOString(),
		windowDays: 7,
		emptyWeek: false,
		health: {
			windowDays: 7,
			scannedSessions: 50,
			totalSessionsInWindow: 50,
			toolFailureRate: 0.5,
			topFailingTools: [],
			routingHitRate: 0.8,
			manualOverrides: 0,
			compactionReworks: 0,
			totalTokens: 1000,
			tokenSpikeSessions: 0,
			auditTokensUsed: 0,
			auditDurationMs: 0,
		},
		anomalies: {
			repeatedToolErrors: bigErrors,
			shortUtteranceMisroutes: [],
			compactionReworks: [],
			tokenSpikes: [],
			manualOverrides: [],
		},
		decisionCorpusStats: { totalRows: 0, highConfOverrides: 0, fallbackRows: 0 },
		synthesizedCases: [],
		verifiedPassRuns: [],
		memoryGroom: { supported: false, totalCount: 0, mergeCount: 0, supersedeCount: 0, compressCount: 0 },
	});
	expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(RSI_MAX_BUNDLE_BYTES);
});

it("blocks parent-directory symlink/junction escape on pi-bots and drone subdirs", async () => {
	const agentDir = makeTempDir("rsi-parent-sym-");
	const outside = makeTempDir("rsi-parent-out-");
	const fakeBots = join(outside, "pi-bots-outside");
	mkdirSync(fakeBots, { recursive: true });
	writeFileSync(
		join(fakeBots, "runs.json"),
		JSON.stringify({
			runs: [{ runId: "esc-1", to: "analysis", stallAborted: true, stallReason: "ESCAPED_PARENT_SECRET" }],
		}),
	);
	linkDirCrossPlatform(fakeBots, join(agentDir, "pi-bots"));

	const bundle = await collectAuditBundle({ agentDir });
	expect(JSON.stringify(bundle)).not.toContain("ESCAPED_PARENT_SECRET");
});

it("redacts nested secret keys, circular refs, and prototype keys safely", () => {
	const nested: Record<string, unknown> = JSON.parse(
		'{"__proto__":{"polluted":true},"constructor":{"bad":1},"headers":{"Authorization":"Bearer hdr_tok_123","x-api-key":"short-secret"},"auth":{"password":"hunter2"},"arr":["https://api.example.com/v1?api_key=qsec&sig=99#frag","wss://ws.example.com/live?token=wssec_123"]}',
	);
	nested.self = nested;

	const scrubbed = scrubRsiValue(nested, 500) as Record<string, unknown>;
	expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
	expect(Object.hasOwn(scrubbed, "__proto__")).toBe(false);
	expect(Object.hasOwn(scrubbed, "constructor")).toBe(false);
	expect(scrubbed.self).toBe("[Circular]");
	const serialized = JSON.stringify(scrubbed);
	for (const leak of ["hdr_tok_123", "short-secret", "hunter2", "qsec", "wssec_123"]) {
		expect(serialized).not.toContain(leak);
	}
});

it("redacts multiline headers, vendor token prefixes, PGP blocks, and nested project paths", () => {
	const multi = [
		"Bearer\n  multiline_bearer_secret_99",
		"Basic\n  dXNlcjpwYXNz",
		"hf_abcdefghijklmnopqrstuvwxyz1234",
		"xapp-1-A0123456-7890-abcdef",
		"pypi-AgEIcHlwaS5vcmcCJDEyMzQ1Njc4",
		"rk_live_1234567890abcdef1234",
		"whsec_1234567890abcdef1234",
		"SG.abcdefghijklmnop.1234567890abcdef",
		"-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG\nabcdef1234567890\n-----END PGP PRIVATE KEY BLOCK-----",
	].join("\n");
	const cleanMd = scrubRsiMarkdown(multi, 4000);
	for (const leak of [
		"multiline_bearer_secret_99",
		"dXNlcjpwYXNz",
		"hf_abcdefghijklmnopqrstuvwxyz1234",
		"xapp-1-A0123456-7890-abcdef",
		"pypi-AgEIcHlwaS5vcmcCJDEyMzQ1Njc4",
		"rk_live_1234567890abcdef1234",
		"whsec_1234567890abcdef1234",
		"SG.abcdefghijklmnop.1234567890abcdef",
		"BEGIN PGP PRIVATE KEY BLOCK",
		"abcdef1234567890",
	]) {
		expect(cleanMd).not.toContain(leak);
	}

	const projectInsideHome = join(homedir(), "sensitive-patient-study");
	expect(
		scrubRsiText(`failed at ${projectInsideHome.replaceAll("\\", "/")}/a.tsv`, 200, [projectInsideHome]),
	).toContain("<PROJECT_1>/a.tsv");
});
