/**
 * Manual calibration against a real decision-model service (never run by tests or CI):
 *
 *   DECISION_CALIBRATION_URL=https://api.typesafe.ai/v1/ DECISION_CALIBRATION_MODEL=jev-latest \
 *   DECISION_CALIBRATION_KEY=... npx vite-node packages/backend/src/decisions/calibrate-cli.ts \
 *     packages/backend/test/fixtures/decision-calibration.json 0.9
 *
 * The key stays in a throwaway agent directory that is deleted afterwards; the user's ~/.pi is not touched.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCalibrationSamples, runCalibration } from "./calibration";
import { createDecisionPoint } from "./decision-point";

async function main(): Promise<number> {
	const [fixture, min = "0.9"] = process.argv.slice(2);
	const { DECISION_CALIBRATION_URL: baseUrl, DECISION_CALIBRATION_KEY: key } = process.env;
	const model = process.env.DECISION_CALIBRATION_MODEL ?? "jev-latest";
	if (!fixture || !baseUrl || !key) {
		console.error(
			"usage: DECISION_CALIBRATION_URL=… DECISION_CALIBRATION_KEY=… calibrate-cli <samples.json> [min]",
		);
		return 2;
	}
	const agentDir = mkdtempSync(join(tmpdir(), "drone-decision-calibration-"));
	try {
		const point = createDecisionPoint({ agentDir: () => agentDir });
		await point.saveSettings({ enabled: true, baseUrl, model, timeoutMs: 10_000 });
		await point.setApiKey(key);
		const samples = parseCalibrationSamples(JSON.parse(readFileSync(fixture, "utf8")));
		const report = await runCalibration(point, samples, Number(min));
		console.log(JSON.stringify(report, null, 2));
		return report.passed ? 0 : 1;
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
}

process.exitCode = await main();
