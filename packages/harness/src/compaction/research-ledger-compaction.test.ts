import { EventEmitter } from "node:events";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { buildCompactionCheckpointInstructions } from "./checkpoint.ts";
import { extractCompactionIdentifiers } from "./identifiers.ts";
import { queryResearchLedgerSummary, RESEARCH_LEDGER_SUMMARY_TOPIC } from "./research-ledger-block.ts";

describe("M4 research ledger compaction fidelity", () => {
	it("extracts H/F/N IDs only when ledger context keywords are present", () => {
		const ledgerMsgs = [
			{
				role: "user" as const,
				content: "Hypothesis H001 was rejected after null check N001; finding F002 remains exploratory.",
				timestamp: 1,
			},
		];
		const extracted = extractCompactionIdentifiers(ledgerMsgs);
		expect(extracted.values).toEqual(expect.arrayContaining(["H001", "N001", "F002"]));

		const codeMsgs = [
			{
				role: "user" as const,
				content: "Updated color token H001 and register F002 in the CSS layout helper N001.",
				timestamp: 2,
			},
		];
		const codeExtracted = extractCompactionIdentifiers(codeMsgs);
		expect(codeExtracted.values).not.toContain("H001");
		expect(codeExtracted.values).not.toContain("F002");
		expect(codeExtracted.values).not.toContain("N001");
	});

	it("injects research_ledger instructions when present and leaves output unchanged when absent", () => {
		const base = buildCompactionCheckpointInstructions({});
		const withEmpty = buildCompactionCheckpointInstructions({ researchLedgerBlock: "   " });
		expect(withEmpty).toBe(base);

		const ledgerSummary = [
			"[Research Ledger]",
			"✗ H002: Pseudoreplicate cell test — DO NOT RETRY: inflated FPR under permutation",
			"Verdict: NO_SIGNAL_DETECTED | Findings: 0 supported, 1 exploratory (0 verified)",
		].join("\n");
		const withLedger = buildCompactionCheckpointInstructions({ researchLedgerBlock: ledgerSummary });
		expect(withLedger).toContain("<research_ledger>");
		expect(withLedger).toContain("## Decisions");
		expect(withLedger).toContain("### Hard facts (verbatim)");
		expect(withLedger).toContain("✗ H002");
		expect(withLedger).toContain("NO_SIGNAL_DETECTED");
	});

	it("queries pi-inquiry:ledger-summary/v1 and degrades safely when absent", async () => {
		const emitter = new EventEmitter();
		const pi = {
			events: {
				emit: (topic: string, payload: unknown) => emitter.emit(topic, payload),
				on: (topic: string, fn: (payload: unknown) => void) => {
					emitter.on(topic, fn);
					return () => emitter.off(topic, fn);
				},
			},
		} as unknown as Pick<ExtensionAPI, "events">;

		expect(await queryResearchLedgerSummary(pi)).toBeUndefined();

		emitter.on(RESEARCH_LEDGER_SUMMARY_TOPIC, (raw: unknown) => {
			const req = raw as { reply: (val: unknown) => void };
			req.reply(Promise.resolve({ v: 1, summary: "[Research Ledger]\n✗ H001: test — DO NOT RETRY: null" }));
		});
		const summary = await queryResearchLedgerSummary(pi);
		expect(summary).toContain("✗ H001");
	});
});
