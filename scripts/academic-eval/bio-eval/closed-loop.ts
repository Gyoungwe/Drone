import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import {
	makeDeliverFilesTool,
	PI_BOTS_HANDOFF_QUERY_CHANNEL,
	PI_BOTS_HANDOFF_VERIFY_CHANNEL,
} from "../../../packages/harness/src/deliver-files/index.ts";
import {
	buildSmallRnaSeqCounts,
	computeDifferentialExpression,
	type DeRow,
	renderVolcanoSvg,
} from "./closed-loop-data.ts";
import type { ClosedLoopEvidence } from "./types.ts";

interface CapsuleEntry {
	readonly path: string;
	readonly sha256: string;
	readonly bytes: number;
}

function sha256Hex(content: Buffer | string): string {
	return createHash("sha256").update(content).digest("hex");
}

function buildAnalysisOutputs(cwd: string): {
	planSha256: string;
	runDir: string;
	artifactRelPaths: string[];
	deRows: DeRow[];
} {
	const dataDir = join(cwd, "data");
	const runDir = join(cwd, "analysis-results", "run-bio-eval");
	mkdirSync(dataDir, { recursive: true });
	mkdirSync(runDir, { recursive: true });

	const dataset = buildSmallRnaSeqCounts();
	const countsCsv = [
		dataset.header.join(","),
		...dataset.rows.map((r) => `${r.gene},${r.counts.join(",")}`),
	].join("\n");
	writeFileSync(join(dataDir, "counts_6samples_50genes.csv"), `${countsCsv}\n`, "utf8");

	const planObj = {
		schemaVersion: 1,
		studyId: "bio-eval-e2e-rnaseq",
		design: "~ condition",
		groups: { control: ["CTRL_1", "CTRL_2", "CTRL_3"], treated: ["TREAT_1", "TREAT_2", "TREAT_3"] },
		multipleTesting: "Benjamini-Hochberg",
		thresholds: { padj: 0.05, absLog2Fc: 1.0 },
		controlsVerified: true,
	};
	const planJson = `${JSON.stringify(planObj, null, 2)}\n`;
	writeFileSync(join(runDir, "analysis-plan.json"), planJson, "utf8");
	const planSha256 = sha256Hex(planJson);

	const deRows = computeDifferentialExpression(dataset.rows);
	const deCsv = [
		"gene,ctrl_mean,treat_mean,log2FoldChange,pvalue,padj,significant",
		...deRows.map(
			(r) =>
				`${r.gene},${r.ctrlMean.toFixed(2)},${r.treatMean.toFixed(2)},${r.log2Fc.toFixed(4)},${r.pValue.toExponential(3)},${r.padj.toExponential(3)},${r.significant}`,
		),
	].join("\n");
	const sourceTsv = [
		"gene\tlog2FoldChange\tpadj\tsignificant",
		...deRows.map((r) => `${r.gene}\t${r.log2Fc.toFixed(4)}\t${r.padj.toExponential(3)}\t${r.significant}`),
	].join("\n");

	writeFileSync(join(runDir, "de_results.csv"), `${deCsv}\n`, "utf8");
	writeFileSync(join(runDir, "source_data.tsv"), `${sourceTsv}\n`, "utf8");
	writeFileSync(join(runDir, "volcano.svg"), `${renderVolcanoSvg(deRows)}\n`, "utf8");

	return {
		planSha256,
		runDir,
		artifactRelPaths: [
			"analysis-results/run-bio-eval/de_results.csv",
			"analysis-results/run-bio-eval/source_data.tsv",
			"analysis-results/run-bio-eval/volcano.svg",
		],
		deRows,
	};
}

function captureAndReplayCapsule(
	cwd: string,
	runDir: string,
	planSha256: string,
	artifactRelPaths: readonly string[],
): {
	checkpointId: string;
	entries: CapsuleEntry[];
	replayTotalChecks: number;
	replayPassedChecks: number;
} {
	const entries: CapsuleEntry[] = artifactRelPaths.map((rel) => {
		const buf = readFileSync(join(cwd, rel));
		return { path: rel, sha256: sha256Hex(buf), bytes: buf.length };
	});
	const checkpointId = sha256Hex(JSON.stringify({ planSha256, entries }));
	writeFileSync(
		join(runDir, "evidence-manifest.json"),
		`${JSON.stringify({ v: 1, planSha256, checkpointId, entries }, null, 2)}\n`,
		"utf8",
	);
	writeFileSync(
		join(runDir, "evidence-capsule.json"),
		`${JSON.stringify({ v: 1, checkpointId, planSha256, artifactCount: entries.length }, null, 2)}\n`,
		"utf8",
	);

	let replayPassedChecks = 0;
	for (const entry of entries) {
		const diskHash = sha256Hex(readFileSync(join(cwd, entry.path)));
		if (diskHash === entry.sha256) replayPassedChecks += 1;
	}
	const diskPlanHash = sha256Hex(readFileSync(join(runDir, "analysis-plan.json")));
	if (diskPlanHash === planSha256) replayPassedChecks += 1;

	return { checkpointId, entries, replayTotalChecks: entries.length + 1, replayPassedChecks };
}

function wireSignedReviewBus(secretKey: Buffer) {
	const bus = createEventBus();
	const state: { signed: boolean; handoff?: Record<string, unknown> } = { signed: false };
	bus.on(PI_BOTS_HANDOFF_QUERY_CHANNEL, (raw) => {
		const req = raw as { reply?: (v: unknown) => void };
		if (!state.signed || !state.handoff) {
			req.reply?.({ found: false });
			return;
		}
		req.reply?.({
			found: true,
			handoff: state.handoff,
			signed: true,
			signatureValid: true,
			filesUnchanged: true,
		});
	});
	bus.on(PI_BOTS_HANDOFF_VERIFY_CHANNEL, (raw) => {
		const req = raw as { signature?: string; payload?: unknown; reply?: (v: unknown) => void };
		const expected = createHmac("sha256", secretKey)
			.update(JSON.stringify(req.payload ?? {}))
			.digest("hex");
		const valid = req.signature === expected;
		req.reply?.({ valid, reason: valid ? undefined : "hmac-mismatch" });
	});
	return { bus, state };
}

async function verifyDeliverGateLifecycle(
	cwd: string,
	artifactRelPaths: readonly string[],
	entries: readonly CapsuleEntry[],
): Promise<{ unreviewedBlocked: boolean; reviewedDelivered: boolean; tamperedBlocked: boolean }> {
	const secretKey = randomBytes(32);
	const { bus, state } = wireSignedReviewBus(secretKey);
	const deliverTool = makeDeliverFilesTool(bus);
	const toolFiles = artifactRelPaths.map((path) => ({
		path,
		title: path.split("/").at(-1) ?? path,
	}));
	const toolCtx = { cwd } as Parameters<typeof deliverTool.execute>[4];

	let unreviewedBlocked = false;
	try {
		await deliverTool.execute("gate-neg-1", { files: toolFiles }, undefined, undefined, toolCtx);
	} catch (err) {
		unreviewedBlocked = err instanceof Error && err.message.includes("deliver_files refused");
	}

	const reviewedFiles = entries.map((e) => ({ path: resolve(cwd, e.path), sha256: e.sha256 }));
	const payload = {
		id: "hoff-bio-eval-1",
		runId: "run-bio-eval",
		botId: "review",
		verdict: "pass",
		reviewedFiles,
	};
	const signature = createHmac("sha256", secretKey).update(JSON.stringify(payload)).digest("hex");
	state.signed = true;
	state.handoff = { ...payload, bundledReview: true, signature, signatureKeyId: "host-k1" };

	const delivered = await deliverTool.execute(
		"gate-pos-1",
		{ files: toolFiles },
		undefined,
		undefined,
		toolCtx,
	);
	const details = delivered.details as { files: Array<{ review?: { independent: boolean } }> };
	const reviewedDelivered =
		details.files.length === artifactRelPaths.length &&
		details.files.every((f) => f.review?.independent === true);

	const firstRel = artifactRelPaths[0];
	const firstToolFile = toolFiles[0];
	let tamperedBlocked = false;
	if (firstRel && firstToolFile) {
		const csvAbs = join(cwd, firstRel);
		writeFileSync(csvAbs, `${readFileSync(csvAbs, "utf8")}#tamper\n`, "utf8");
		try {
			await deliverTool.execute("gate-neg-2", { files: [firstToolFile] }, undefined, undefined, toolCtx);
		} catch (err) {
			tamperedBlocked = err instanceof Error && err.message.includes("does not match signed review digest");
		}
	}
	return { unreviewedBlocked, reviewedDelivered, tamperedBlocked };
}

/**
 * Execute the 4-stage hard-gate closed-loop verification on a real 6-sample x 50-gene RNA-seq matrix
 * in an isolated /tmp/drone-bio-eval-* directory and remove the temp directory upon completion.
 */
export async function runClosedLoopVerification(options?: {
	cleanup?: boolean;
}): Promise<ClosedLoopEvidence> {
	const cleanup = options?.cleanup ?? true;
	const cwd = mkdtempSync(join(tmpdir(), "drone-bio-eval-e2e-"));
	try {
		const { planSha256, runDir, artifactRelPaths, deRows } = buildAnalysisOutputs(cwd);
		const capsule = captureAndReplayCapsule(cwd, runDir, planSha256, artifactRelPaths);
		const gate = await verifyDeliverGateLifecycle(cwd, artifactRelPaths, capsule.entries);
		const evidenceReplayPassRate =
			capsule.replayTotalChecks > 0 ? capsule.replayPassedChecks / capsule.replayTotalChecks : 0;
		return {
			passed:
				gate.unreviewedBlocked &&
				gate.reviewedDelivered &&
				gate.tamperedBlocked &&
				evidenceReplayPassRate === 1,
			workspaceCleaned: cleanup,
			sampleCount: 6,
			geneCount: deRows.length,
			significantGeneCount: deRows.filter((r) => r.significant).length,
			planSha256,
			capsuleCheckpointId: capsule.checkpointId,
			...gate,
			replayTotalChecks: capsule.replayTotalChecks,
			replayPassedChecks: capsule.replayPassedChecks,
			evidenceReplayPassRate,
			artifacts: artifactRelPaths,
		};
	} finally {
		if (cleanup && existsSync(cwd)) rmSync(cwd, { recursive: true, force: true });
	}
}
