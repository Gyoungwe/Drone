import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createDecisionCorpusStore, parseCorpusJsonl } from "./corpus-store";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("reads v1 rows and persists complete, scrubbed v2 decision metadata", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "drone-corpus-v2-"));
	roots.push(agentDir);
	const store = createDecisionCorpusStore(() => agentDir);
	const file = store.filePathFor("bot-dispatch.v1");
	const legacy = {
		v: 1,
		traceId: "legacy-trace",
		t: "2026-12-10T00:00:00.000Z",
		question: "bot-dispatch.v1",
		input: { request: "Run a figure export", candidates: "analysis/review" },
		jev: { model: "legacy-model", source: "fallback", verdicts: { route: ["none", null] } },
		teacher: null,
		outcome: null,
	};
	mkdirSync(store.corpusDir(), { recursive: true });
	writeFileSync(file, `${JSON.stringify(legacy)}\n`);
	expect(await store.readQuestion("bot-dispatch.v1")).toMatchObject([{ v: 1, traceId: "legacy-trace" }]);
	await store.append({
		v: 1,
		traceId: "new-trace",
		t: "2026-12-10T00:00:01.000Z",
		question: "bot-dispatch.v1",
		input: { request: "Run a figure export", candidates: "analysis/review" },
		jev: {
			model: "laya-local/model",
			engine: "laya-local",
			source: "model",
			verdicts: { route: ["none", 0.87] },
		},
		rawMinConfidence: 0.87,
		rawConfidences: { route: 0.87 },
		latencyMs: 143,
		domain: ["figures-presentation", "external-apps"],
		errorKind: "timeout",
		teacher: null,
		outcome: null,
	});

	const rows = parseCorpusJsonl(readFileSync(file, "utf8"));
	expect(rows[0]).toMatchObject({ v: 1, traceId: "legacy-trace" });
	expect(rows[1]).toMatchObject({
		v: 2,
		traceId: "new-trace",
		jev: { engine: "laya-local" },
		rawMinConfidence: 0.87,
		rawConfidences: { route: 0.87 },
		latencyMs: 143,
		domain: ["figures-presentation", "external-apps"],
		errorKind: "timeout",
	});
});

it("omits invalid metadata enums when reading persisted rows", () => {
	const row = parseCorpusJsonl(
		JSON.stringify({
			v: 2,
			traceId: "enum-trace",
			t: "2026-12-10T00:00:01.000Z",
			question: "recall-gate.v1",
			input: { request: "safe request" },
			jev: {
				model: "model",
				engine: "rule",
				source: "fallback",
				verdicts: { needVault: [false, null] },
			},
			errorKind: "private user data",
			domain: ["external-apps", "private user data"],
			teacher: null,
			outcome: null,
		}),
	)[0];
	expect(row?.errorKind).toBeUndefined();
	expect(row).toMatchObject({ domain: ["external-apps"] });
});
