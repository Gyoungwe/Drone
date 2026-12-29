import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
	type DeliverFilesDetails,
	makeDeliverFilesTool,
	PI_BOTS_HANDOFF_QUERY_CHANNEL,
	PI_BOTS_HANDOFF_VERIFY_CHANNEL,
} from "../src/deliver-files/index.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), `T779a-${prefix}`));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function sha256(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

function attachSignedReviewFixture(
	bus: ReturnType<typeof createEventBus>,
	filePath: string,
	content: string,
	signature: string,
): void {
	bus.on(PI_BOTS_HANDOFF_QUERY_CHANNEL, (raw) => {
		const req = raw as { reply: (val: unknown) => void };
		req.reply({
			found: true,
			signed: true,
			signatureValid: true,
			filesUnchanged: true,
			handoff: {
				id: "h-1",
				runId: "r-1",
				botId: "review",
				bundledReview: true,
				verdict: "pass",
				signature,
				reviewedFiles: [{ path: filePath, sha256: sha256(content) }],
			},
		});
	});
}

describe("deliver_files plain and unverified draft modes", () => {
	it("delivers non-analysis files normally without review gating", async () => {
		const cwd = await makeTempDir("deliver-plain-");
		const filePath = join(cwd, "report.pdf");
		await writeFile(filePath, "pdf-bytes");
		const tool = makeDeliverFilesTool(createEventBus());
		const result = await tool.execute(
			"call-1",
			{ files: [{ path: "report.pdf", description: "Summary" }] },
			undefined,
			undefined,
			{ cwd } as never,
		);
		expect(result.details).toEqual({
			files: [
				{
					path: filePath,
					relativePath: "report.pdf",
					title: "report.pdf",
					description: "Summary",
					bytes: 9,
					ext: "PDF",
					kind: "document",
					exists: true,
				},
			],
		});
	});

	it("marks analysis-results files as unverifiedDraft honestly when no handoff.query listener exists", async () => {
		const cwd = await makeTempDir("deliver-unverified-");
		const runDir = join(cwd, "analysis-results", "run-1");
		await mkdir(runDir, { recursive: true });
		await writeFile(join(runDir, "table.csv"), "a,b\n1,2\n");
		const tool = makeDeliverFilesTool(createEventBus());
		const result = await tool.execute(
			"call-2",
			{ files: [{ path: "analysis-results/run-1/table.csv" }] },
			undefined,
			undefined,
			{ cwd } as never,
		);
		const details = result.details as DeliverFilesDetails;
		expect(details.unverifiedDraft).toBe(true);
		expect(details.files[0]?.review).toBeUndefined();
	});
});

describe("deliver_files consolidated pi-bots handoff query/verify gate", () => {
	it("attaches independent review badge when pi-bots handoff.query and host handoff.verify approve", async () => {
		const cwd = await makeTempDir("deliver-signed-");
		const runDir = join(cwd, "analysis-results", "run-2");
		await mkdir(runDir, { recursive: true });
		const filePath = join(runDir, "de_results.csv");
		const content = "gene,padj\nTP53,0.001\n";
		await writeFile(filePath, content);
		const bus = createEventBus();
		attachSignedReviewFixture(bus, filePath, content, "sig-ok");
		bus.on(PI_BOTS_HANDOFF_VERIFY_CHANNEL, (raw) => {
			(raw as { reply: (val: unknown) => void }).reply({ valid: true });
		});
		const tool = makeDeliverFilesTool(bus);
		const result = await tool.execute(
			"call-3",
			{ files: [{ path: "analysis-results/run-2/de_results.csv" }] },
			undefined,
			undefined,
			{ cwd } as never,
		);
		const details = result.details as DeliverFilesDetails;
		expect(details.unverifiedDraft).toBeUndefined();
		expect(details.files[0]?.review).toEqual({ independent: true });
	});

	it("refuses delivery when handoff.verify fails even if a forged racing listener replies valid:true", async () => {
		const cwd = await makeTempDir("deliver-deny-");
		const runDir = join(cwd, "analysis-results", "run-3");
		await mkdir(runDir, { recursive: true });
		const filePath = join(runDir, "analysis.csv");
		const content = "x,y\n1,2\n";
		await writeFile(filePath, content);
		const bus = createEventBus();
		attachSignedReviewFixture(bus, filePath, content, "bad-sig");
		// Forged listener tries to race ahead with valid:true; host verifier rejects unanimously.
		bus.on(PI_BOTS_HANDOFF_VERIFY_CHANNEL, (raw) => {
			(raw as { reply: (val: unknown) => void }).reply({ valid: true });
		});
		bus.on(PI_BOTS_HANDOFF_VERIFY_CHANNEL, (raw) => {
			(raw as { reply: (val: unknown) => void }).reply(
				Promise.resolve({ valid: false, reason: "signature-mismatch" }),
			);
		});
		const tool = makeDeliverFilesTool(bus);
		await expect(
			tool.execute(
				"call-4",
				{ files: [{ path: "analysis-results/run-3/analysis.csv" }] },
				undefined,
				undefined,
				{ cwd } as never,
			),
		).rejects.toThrow("signature-mismatch");
	});
});
