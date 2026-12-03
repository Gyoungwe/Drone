import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HandoffRecord } from "@drone/shared";
import { expect } from "vitest";
import { reviewFilesFor } from "../../src/handoffs/review-scope";
import { HANDOFFS_DIR } from "../../src/handoffs/store";
import type { SubagentDefinition } from "../../src/tools/subagent/agents";
import { gateHost, passReport } from "./review-gate";
import type { TestKeychain } from "./test-keychain";

/** T666 fixture: an analysis result in its results folder, reviews dispatched the way the subagent tool does. */
export async function signedGate(options: { maxRuns?: number; keychain?: TestKeychain | null } = {}) {
	const host = await gateHost(options);
	const analysis = await host.work(host.find("analysis"));
	const resultDir = (await analysis.record())?.resultDir ?? "";
	const table = join(resultDir, "de.tsv");
	await writeFile(table, "gene\tlog2_fold_change\tadjusted_p_value\nG1\t1.2\t0.01\n");
	await analysis.finish();
	const review = async (
		verdict: "pass" | "issue" | "none",
		agent: SubagentDefinition = host.find("review"),
	) => {
		const files = await reviewFilesFor(agent, [table], { cwd: host.cwd, roots: [] });
		const run = await host.work(agent, files ? { reviewFiles: files } : {});
		if (verdict !== "none") expect((await run.submit(passReport(table, verdict))).stored).toBe(true);
		await run.finish();
		return run;
	};
	const refusal = async (paths: string[] = [table]) => {
		const error = await host.deliver(paths.map((path) => ({ path }))).then(
			() => undefined,
			(failure: Error) => failure.message,
		);
		expect(error, "delivery should be refused").toBeDefined();
		return error ?? "";
	};
	const recordFile = (runId: string) => join(host.agentDir, "drone", HANDOFFS_DIR, `${runId}.json`);
	/** Edit a handoff record with plain file operations, the way a shell outside Drone would. */
	const tamper = async (runId: string, edit: (raw: HandoffRecord) => void) => {
		const raw = JSON.parse(await readFile(recordFile(runId), "utf8")) as HandoffRecord;
		edit(raw);
		await writeFile(recordFile(runId), `${JSON.stringify(raw, null, 2)}\n`);
	};
	const raw = async (runId: string) => JSON.parse(await readFile(recordFile(runId), "utf8")) as HandoffRecord;
	return { ...host, analysis, resultDir, table, review, refusal, tamper, raw, recordFile };
}

export const UNVERIFIABLE = "cannot be verified (it may have been changed outside Drone)";
