import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import type {
	DroneEvent,
	ResearchLedgerExportBundleResult,
	ResearchLedgerSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { afterEach, expect, it } from "vitest";
import {
	bridgeResearchLedgerUpdated,
	RESEARCH_LEDGER_UPDATED_TOPIC,
} from "../../extensions/host-bus-handlers";
import type { NshHostContext } from "../types";
import { createResearchLedgerHandlers } from "./research-ledger";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sha256(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

function makeCtx(
	projectDir: string,
	onEvent: (ev: DroneEvent) => void = () => undefined,
	onCloseList?: Array<() => void>,
): NshHostContext {
	return {
		backend: {},
		agentDir: join(projectDir, ".agent"),
		defaultCwd: projectDir,
		workspaceRoots: new Set([projectDir]),
		emitEvent: onEvent,
		onClose: onCloseList ? (fn) => onCloseList.push(fn) : undefined,
	};
}

function writeLedger(projectDir: string, snapshot: ResearchLedgerSnapshot): void {
	const dir = join(projectDir, ".pi", "drone", "inquiry");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "research-ledger.json"), JSON.stringify(snapshot, null, 2), "utf8");
}

const SAMPLE_SCRIPT_PATHS = [
	"analysis/run_perm.py",
	"  analysis/run_perm.py  ",
	"analysis/escape_link.py",
	".env",
	"sub/.env.local",
	".envrc",
	"KEY.PEM",
	".GIT/config",
	"reads.fastq",
	"DATA.FASTQ",
	"variants.VCF.GZ",
] as const;

const SAMPLE_HYPOTHESES: ResearchLedgerSnapshot["hypotheses"] = [
	{
		id: "H001",
		statement: "Gene X is upregulated in treated donors",
		status: "supported",
		independentUnit: "n = 6 donors (3 treated vs 3 control)",
		planSha256: "b".repeat(64),
		createdAt: "2026-12-26T00:00:00Z",
		updatedAt: "2026-12-26T01:00:00Z",
	},
	{
		id: "H002",
		statement: "Batch-uncorrected pseudobulk increases power",
		status: "rejected",
		rejectionReason: "Inflated false positive rate under null permutation",
		createdAt: "2026-12-26T00:00:00Z",
		updatedAt: "2026-12-26T00:30:00Z",
	},
];

function makeSampleSnapshot(projectDir: string): ResearchLedgerSnapshot {
	return {
		schemaVersion: 1,
		projectDir,
		currentVerdict: "signal_detected",
		verdictRationale: "Primary endpoint passed 50 full-pipeline donor permutations (p=0.02).",
		hypotheses: SAMPLE_HYPOTHESES,
		findings: [
			{
				id: "F001",
				hypothesisId: "H001",
				claim: "Gene X log2FC = 1.42, BH-FDR = 0.008",
				verdictClass: "supported",
				statisticalSummary: "log2FC=1.42, padj=0.008, n=6 donors",
				scriptPaths: [...SAMPLE_SCRIPT_PATHS],
				figurePaths: ["figs/volcano.png", " figs/volcano.png "],
				citations: [
					{
						refId: "doi:10.1038/s41591-026-00001-x",
						snippet: "Full-pipeline label permutations prevent false positives.",
						validationStatus: "verified",
						matchedSource: "literature_vault_pdf",
						matchedPage: 2,
						checkedAt: "2026-12-26T01:00:00Z",
					},
				],
				createdAt: "2026-12-26T01:00:00Z",
			},
		],
		nullChecks: [
			{
				id: "N001",
				hypothesisId: "H001",
				independentUnit: "n = 6 donors (3 treated vs 3 control)",
				method: "label_permutation",
				permutations: 50,
				empiricalP: 0.02,
				mdeSummary: "log2FC >= 0.8 at 80% power",
				passed: true,
				scriptPath: "analysis/run_perm.py",
				recordedAt: "2026-12-26T00:50:00Z",
			},
		],
		auditMeta: {
			createdAt: "2026-12-26T00:00:00Z",
			updatedAt: "2026-12-26T01:00:00Z",
			lastModel: "claude-opus",
		},
	};
}

function tryFileSymlinkSync(target: string, path: string): boolean {
	try {
		symlinkSync(target, path);
		return true;
	} catch (err) {
		if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") return false;
		throw err;
	}
}

function seedExportWorkspace(): { root: string; projectDir: string; hasEscapeSymlink: boolean } {
	const root = mkdtempSync(join(tmpdir(), "drone-ledger-export-"));
	tempDirs.push(root);
	const projectDir = join(root, "study-alpha");
	const outsideFile = join(root, "secret-outside.py");
	mkdirSync(join(projectDir, "analysis"), { recursive: true });
	mkdirSync(join(projectDir, "figs"), { recursive: true });
	mkdirSync(join(projectDir, "sub"), { recursive: true });
	mkdirSync(join(projectDir, ".git"), { recursive: true });
	writeFileSync(outsideFile, "print('escaped')\n");
	const fakeApiKey = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz1234567890ABCD"].join("-");
	const fakeBearer = [
		"Bearer ",
		"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
		".eyJzdWIiOiIxMjM0NTY3ODkwIn0",
		".abcdef123456",
	].join("");
	writeFileSync(
		join(projectDir, "analysis", "run_perm.py"),
		[
			`OPENAI_KEY = "${fakeApiKey}"`,
			`AUTH = "${fakeBearer}"`,
			'ENDPOINT = "https://alice:topsecret@api.example.org/v1/data?api_key=xyz987"',
			"print('permutation complete')",
		].join("\n"),
	);
	writeFileSync(join(projectDir, ".env"), "SECRET_TOKEN=super-secret-value\n");
	writeFileSync(join(projectDir, "sub", ".env.local"), "LOCAL_SECRET=1\n");
	writeFileSync(join(projectDir, ".envrc"), "export API_KEY=1\n");
	writeFileSync(join(projectDir, "KEY.PEM"), "PRIVATE\n");
	writeFileSync(join(projectDir, ".git", "config"), "[core]\n");
	writeFileSync(join(projectDir, "reads.fastq"), "@SEQ_ID\nACGT\n+\nIIII\n");
	writeFileSync(join(projectDir, "DATA.FASTQ"), "@SEQ\nACGT\n+\nIIII\n");
	writeFileSync(join(projectDir, "variants.VCF.GZ"), "gz");
	const hasEscapeSymlink = tryFileSymlinkSync(outsideFile, join(projectDir, "analysis", "escape_link.py"));
	writeFileSync(
		join(projectDir, "figs", "volcano.png"),
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
	);
	writeLedger(projectDir, makeSampleSnapshot(projectDir));
	return { root, projectDir, hasEscapeSymlink };
}

function extractAndVerifyZip(zipPath: string, extractDir: string): void {
	if (process.platform === "win32") {
		mkdirSync(extractDir, { recursive: true });
		execFileSync("tar", ["-xf", zipPath, "-C", extractDir], { encoding: "utf8" });
		return;
	}
	const unzipTest = execFileSync("unzip", ["-t", zipPath], { encoding: "utf8" });
	expect(unzipTest).toContain("No errors detected");
	execFileSync("unzip", ["-q", "-o", zipPath, "-d", extractDir], { encoding: "utf8" });
}

it("exports a verified ZIP with Verdict-First REPORT.md, exact SHA-256 manifest, deduplicates whitespace paths, skips unsafe files, and redacts secrets", async () => {
	const { root, projectDir, hasEscapeSymlink } = seedExportWorkspace();
	const handlers = createResearchLedgerHandlers(makeCtx(projectDir));
	const loaded = (await handlers["researchLedger.get"]?.({ projectDir })) as ResearchLedgerSnapshot | null;
	expect(loaded?.currentVerdict).toBe("signal_detected");

	const exported = (await handlers["researchLedger.exportBundle"]?.({
		projectDir,
		includeScripts: true,
		includeFigures: true,
	})) as ResearchLedgerExportBundleResult;

	expect(exported.redactedCount).toBeGreaterThan(0);
	expect(exported.skippedFiles.map((s) => s.path)).toEqual(
		expect.arrayContaining([
			...(hasEscapeSymlink ? ["analysis/escape_link.py"] : []),
			...`.env,sub/.env.local,.envrc,KEY.PEM,.GIT/config,reads.fastq,DATA.FASTQ,variants.VCF.GZ`.split(","),
		]),
	);
	expect(sha256(readFileSync(exported.zipPath))).toBe(exported.sha256);

	const extractDir = join(root, "extracted");
	extractAndVerifyZip(exported.zipPath, extractDir);

	const top15 = readFileSync(join(extractDir, "REPORT.md"), "utf8").split("\n").slice(0, 15).join("\n");
	expect(top15).toContain("SCIENTIFIC VERDICT: SIGNAL DETECTED");
	expect(top15).toContain("Independent Statistical Unit");
	expect(top15).toContain("Null-First Control");

	const scriptContent = readFileSync(join(extractDir, "scripts/analysis/run_perm.py"), "utf8");
	expect(scriptContent).not.toContain("abcdefghijklmnopqrstuvwxyz1234567890");
	expect(scriptContent).not.toContain("eyJhbGciOiJIUzI1NiIs");
	expect(scriptContent).not.toContain("alice:topsecret");
	expect(scriptContent).not.toContain("api_key=xyz987");

	const provenance = JSON.parse(readFileSync(join(extractDir, "provenance.json"), "utf8")) as {
		files: Record<string, { sha256: string; bytes: number }>;
	};
	for (const [rel, meta] of Object.entries(provenance.files)) {
		const actual = readFileSync(join(extractDir, rel));
		expect(sha256(actual)).toBe(meta.sha256);
		expect(actual.length).toBe(meta.bytes);
	}
});

it("rejects in-project symlink targets and symlink export directories without overwriting original files", async () => {
	const { projectDir } = seedExportWorkspace();
	const readmePath = join(projectDir, "README.md");
	const originalReadme = "# Do not overwrite\n";
	writeFileSync(readmePath, originalReadme, "utf8");
	mkdirSync(join(projectDir, "exports"), { recursive: true });
	const handlers = createResearchLedgerHandlers(makeCtx(projectDir));
	if (tryFileSymlinkSync(readmePath, join(projectDir, "exports", "out.zip"))) {
		await expect(
			handlers["researchLedger.exportBundle"]?.({ projectDir, outputPath: "exports/out.zip" }),
		).rejects.toMatchObject({ code: "INVALID_PATH" });
		expect(readFileSync(readmePath, "utf8")).toBe(originalReadme);
	}

	const otherDir = join(projectDir, "otherDir");
	mkdirSync(otherDir, { recursive: true });
	symlinkSync(
		otherDir,
		join(projectDir, "exports-link"),
		process.platform === "win32" ? "junction" : undefined,
	);
	await expect(
		handlers["researchLedger.exportBundle"]?.({ projectDir, outputPath: "exports-link/bundle.zip" }),
	).rejects.toMatchObject({ code: "INVALID_PATH" });
});

it("emits research_ledger_updated on cold-start first write via host event bus bridge", async () => {
	const root = mkdtempSync(join(tmpdir(), "drone-ledger-coldstart-"));
	tempDirs.push(root);
	const projectDir = join(root, "fresh-study");
	mkdirSync(projectDir, { recursive: true });

	const events: DroneEvent[] = [];
	const cleanups: Array<() => void> = [];
	const handlers = createResearchLedgerHandlers(makeCtx(projectDir, (ev) => events.push(ev), cleanups));

	expect(await handlers["researchLedger.get"]?.({ projectDir })).toBeNull();

	const emitter = new EventEmitter();
	const bus: EventBus = {
		emit: (topic, payload) => {
			emitter.emit(topic, payload);
		},
		on: (topic, handler) => {
			emitter.on(topic, handler);
			return () => emitter.off(topic, handler);
		},
	};
	const stopBridge = bridgeResearchLedgerUpdated(bus, projectDir);
	writeLedger(projectDir, makeSampleSnapshot(projectDir));
	bus.emit(RESEARCH_LEDGER_UPDATED_TOPIC, { v: 1, projectDir, currentVerdict: "signal_detected" });

	await new Promise((r) => setTimeout(r, 40));
	stopBridge();
	for (const fn of cleanups) fn();

	const updated = events.find((e) => e.type === "research_ledger_updated");
	expect(updated).toBeDefined();
	if (updated && updated.type === "research_ledger_updated") {
		expect(updated.snapshot?.currentVerdict).toBe("signal_detected");
	}
});

it("records DRONE_SHELL_VERSION in provenance.json when npm_package_version is unset", async () => {
	const { root, projectDir } = seedExportWorkspace();
	const prevShellVersion = process.env.DRONE_SHELL_VERSION;
	const prevNpmVersion = process.env.npm_package_version;
	process.env.DRONE_SHELL_VERSION = "0.43.0";
	delete process.env.npm_package_version;
	try {
		const handlers = createResearchLedgerHandlers(makeCtx(projectDir));
		const exported = (await handlers["researchLedger.exportBundle"]?.({
			projectDir,
			includeScripts: false,
			includeFigures: false,
		})) as ResearchLedgerExportBundleResult;

		const extractDir = join(root, "extracted-version");
		extractAndVerifyZip(exported.zipPath, extractDir);
		const provenance = JSON.parse(readFileSync(join(extractDir, "provenance.json"), "utf8")) as {
			droneVersion: string;
		};
		expect(provenance.droneVersion).toBe("0.43.0");
	} finally {
		if (prevShellVersion === undefined) delete process.env.DRONE_SHELL_VERSION;
		else process.env.DRONE_SHELL_VERSION = prevShellVersion;
		if (prevNpmVersion === undefined) delete process.env.npm_package_version;
		else process.env.npm_package_version = prevNpmVersion;
	}
});

it("avoids double figures/ and scripts/ prefixes in ZIP entries and provenance.json", async () => {
	const root = mkdtempSync(join(tmpdir(), "drone-ledger-prefix-"));
	tempDirs.push(root);
	const projectDir = join(root, "study-prefix");
	mkdirSync(join(projectDir, "figures"), { recursive: true });
	mkdirSync(join(projectDir, "plots"), { recursive: true });
	mkdirSync(join(projectDir, "scripts"), { recursive: true });
	mkdirSync(join(projectDir, "analysis"), { recursive: true });

	const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
	writeFileSync(join(projectDir, "figures", "volcano.png"), pngBytes);
	writeFileSync(join(projectDir, "plots", "extra.png"), pngBytes);
	writeFileSync(join(projectDir, "scripts", "run.py"), "print('run')\n", "utf8");
	writeFileSync(join(projectDir, "analysis", "other.py"), "print('other')\n", "utf8");

	const baseSnapshot = makeSampleSnapshot(projectDir);
	const firstFinding = baseSnapshot.findings[0];
	if (!firstFinding) throw new Error("expected sample finding");
	const snapshot: ResearchLedgerSnapshot = {
		...baseSnapshot,
		findings: [
			{
				...firstFinding,
				figurePaths: ["figures/volcano.png", "plots/extra.png"],
				scriptPaths: ["scripts/run.py", "analysis/other.py"],
			},
		],
		nullChecks: [],
	};
	writeLedger(projectDir, snapshot);

	const handlers = createResearchLedgerHandlers(makeCtx(projectDir));
	const exported = (await handlers["researchLedger.exportBundle"]?.({
		projectDir,
		includeScripts: true,
		includeFigures: true,
	})) as ResearchLedgerExportBundleResult;

	const extractDir = join(root, "extracted-prefix");
	extractAndVerifyZip(exported.zipPath, extractDir);

	const provenance = JSON.parse(readFileSync(join(extractDir, "provenance.json"), "utf8")) as {
		files: Record<string, { sha256: string; bytes: number }>;
	};
	const expectedPaths = [
		"figures/volcano.png",
		"figures/plots/extra.png",
		"scripts/run.py",
		"scripts/analysis/other.py",
	];
	for (const rel of expectedPaths) {
		expect(Object.hasOwn(provenance.files, rel)).toBe(true);
		const content = readFileSync(join(extractDir, rel));
		expect(sha256(content)).toBe(provenance.files[rel]?.sha256);
	}
	expect(Object.hasOwn(provenance.files, "figures/figures/volcano.png")).toBe(false);
	expect(Object.hasOwn(provenance.files, "scripts/scripts/run.py")).toBe(false);
});
