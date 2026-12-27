import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { rerankCandidates } from "./recall-candidates.ts";
import type { RecallCandidateItem } from "./recall-types.ts";

function makePi(): ExtensionAPI {
	return { events: { emit: () => undefined } } as unknown as ExtensionAPI;
}

function makeCandidates(): RecallCandidateItem[] {
	return [
		{
			id: "mem-low",
			title: "Low score",
			summary: "Unrelated note",
			source: "memory",
			scope: "project",
			projectScoped: true,
			vectorScore: 0.21,
		},
		{
			id: "mem-foreign",
			title: "Foreign high",
			summary: "Other project",
			source: "memory",
			scope: "project",
			matchedScope: "other-project",
			vectorScore: 0.99,
		},
		{
			id: "mem-1",
			title: "ProjA GPU cluster",
			summary: "Run jobs on hpc-gpu-01",
			source: "memory",
			scope: "project",
			projectScoped: true,
			vectorScore: 0.88,
		},
		{
			id: "mem-2",
			title: "ProjA genome",
			summary: "Use GRCh38 primary",
			source: "memory",
			scope: "project",
			projectScoped: true,
			vectorScore: 0.64,
		},
		{
			id: "mem-3",
			title: "ProjA over cap",
			summary: "Capped at 2",
			source: "memory",
			scope: "project",
			projectScoped: true,
			vectorScore: 0.52,
		},
		{
			id: "vault-1",
			title: "Shared protocol",
			summary: "Shared RNA-seq QC",
			source: "vault",
			scope: "shared",
			vectorScore: 0.75,
		},
	];
}

describe("P3-A: deterministic semantic passthrough when classifier is unavailable", () => {
	it("passes through high-confidence 384d semantic candidates when !classify and enabled=true", async () => {
		const candidates = makeCandidates();
		const res = await rerankCandidates(
			makePi(),
			"test/model",
			"hosted-jev",
			undefined,
			true,
			"Which compute cluster should I use?",
			candidates,
			undefined,
			undefined,
			{ degradedToLexical: false },
		);
		expect(res.selected.map((item) => item.id)).toEqual(["mem-1", "vault-1", "mem-2"]);
		expect(res.summary).toMatchObject({
			totalCandidates: candidates.length,
			keptCount: 3,
			fallbackReason: "classifier-unavailable-passthrough",
		});
	});

	it("keeps enabled=false disabled and guards lexical-degraded passthrough", async () => {
		const candidates = makeCandidates();
		const disabled = await rerankCandidates(
			makePi(),
			"test/model",
			"hosted-jev",
			undefined,
			false,
			"Which compute cluster should I use?",
			candidates,
		);
		expect(disabled.selected).toEqual([]);
		expect(disabled.summary).toMatchObject({ keptCount: 0, fallbackReason: "disabled" });

		const lexReject = await rerankCandidates(
			makePi(),
			"test/model",
			"hosted-jev",
			undefined,
			true,
			"totally unrelated query xyz",
			[candidates[2] as RecallCandidateItem],
			undefined,
			undefined,
			{ degradedToLexical: true },
		);
		expect(lexReject.selected).toEqual([]);
		expect(lexReject.summary?.fallbackReason).toBe("classifier-unavailable");
	});
});
