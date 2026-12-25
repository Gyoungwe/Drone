import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { appendProposalReceipt, memoryReceiptsPath, readMemoryReceipts } from "./memory-receipts";

const roots: string[] = [];
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("tightens pre-existing 0644 memory-receipts.jsonl to 0600 on append", async () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-memory-receipts-"));
	roots.push(dir);
	const ledgerPath = resolve(memoryReceiptsPath(dir));
	mkdirSync(resolve(dir, "drone"), { recursive: true });
	writeFileSync(ledgerPath, "", { mode: 0o644 });
	if (process.platform !== "win32") chmodSync(ledgerPath, 0o644);

	await appendProposalReceipt(ledgerPath, {
		layer: "global",
		file: "preferences.md",
		title: "Keep concise logs",
		proposalTraceId: "trace-0600",
	});

	const receipts = await readMemoryReceipts(ledgerPath);
	expect(receipts).toHaveLength(1);
	expect(receipts[0]?.proposalTraceId).toBe("trace-0600");
	if (process.platform !== "win32") {
		expect(statSync(ledgerPath).mode & 0o777).toBe(0o600);
	}
});
