// @vitest-environment jsdom

import type { UIMessage, UIToolCall } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contextBreakdownFixture } from "../../../../../test/fixtures/context-breakdown";
import { useI18nStore } from "../../i18n";
import { COMPOSER_FOCUS_EVENT, useDraftStore } from "../../stores/drafts";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import {
	BIOSAFETY_REFUSAL_ENTRY,
	BiosafetyFallbackBanner,
	detectBiosafetyFallback,
	MODEL_PICKER_FOCUS_EVENT,
} from "./BiosafetyFallbackBanner";
import { ClaimEvidenceInspector } from "./ClaimEvidenceInspector";
import { ContextView } from "./ContextView";
import { estimateCjkWeightedTokens, summarizeContextBuckets, summarizeSessionBudget } from "./context-model";
import {
	extractProvenanceFromMessages,
	parseProvenanceJsonl,
	resolveLiteratureUrl,
} from "./provenance-inspector-model";
import { extractStudyPlansFromTools, parseStudyPlanDetails, StudyPlanGateCard } from "./StudyPlanGateCard";

vi.stubGlobal("React", React);

function makeFakePi() {
	return {
		onEvent: vi.fn(() => () => undefined),
		prompt: vi.fn(async (_sid: string, _text: string) => ({ ok: true })),
		previewFile: vi.fn(async () => ({
			kind: "text" as const,
			text: JSON.stringify({
				id: "chain-ws-1",
				claim: {
					id: "c1",
					text: "MKI67 upregulated in treated cohort",
					metric: "padj = 1.2e-6, log2FC = 2.41",
					location: "Fig. 2B",
				},
				capsule: {
					runId: "run-deg-01",
					manifestSha256: "abcdef1234567890",
					scriptPath: "scripts/deseq2.R",
					tablePath: "results/deg.csv",
					rowRef: "42",
				},
				hypothesis: {
					hypothesisId: "H-2026-04",
					planSha256: "9876543210fedcba",
					ledgerStatus: "supported",
					planPath: "analysis-plan.json",
				},
				literature: {
					doi: "10.1038/s41586-024-00001-x",
					section: "Results §2",
					excerpt: "MKI67 expression increased 2.4-fold.",
				},
			}),
		})),
		openExternal: vi.fn(async () => undefined),
		getContextBreakdown: vi.fn(async () => contextBreakdownFixture()),
		getContextSegment: vi.fn(async () => ({
			text: "中文生信差异表达分析说明与批次效应控制",
			images: [],
			withheld: false,
			truncated: false,
		})),
		compact: vi.fn(async () => undefined),
		memoryEntries: vi.fn(async () => ({ projectAvailable: true, project: [], global: [] })),
	};
}

function setupPhase4Env() {
	const ref = { pi: makeFakePi() };
	beforeEach(() => {
		ref.pi = makeFakePi();
		vi.stubGlobal("pi", ref.pi);
		useI18nStore.setState({ language: "zh" });
		useSessionsStore.setState({ activeSessionId: "s-phase4", cwd: "/proj/bio" });
		useDraftStore.setState({ bySession: {} });
		useTranscriptStore.setState({ bySession: {} });
		useUiStore.setState({ resourcePreview: null, literatureTarget: null, view: "chat" });
	});
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		vi.stubGlobal("React", React);
	});
	return ref;
}

const STUDY_PLAN_TOOL: UIToolCall = {
	key: "t1",
	id: "t1",
	name: "evidence_freeze_plan",
	args: "{}",
	output: "frozen",
	state: "done",
	details: {
		hypothesisId: "H-DEG-01",
		title: "RNA-seq 批次校正差异表达方案",
		groups: [
			{ name: "Treatment", sampleSize: 4 },
			{ name: "Control", sampleSize: 2 },
		],
		covariates: ["sequencing_batch", "donor_id"],
		statisticalModel: "DESeq2 Wald (~ batch + donor + condition)",
		multipleTesting: "BH-FDR < 0.05",
		acceptanceThresholds: ["|log2FC| >= 1", "MKI67 marker concordant"],
		planSha256: "1a2b3c4d5e6f7890abcdef",
		planPath: "analysis-plan.json",
		controls: { positive: ["MKI67"], negative: ["GAPDH"] },
		negativeLedgerChecked: true,
	},
};

const makeCostMsg = (id: string, cost: number): UIMessage => ({
	kind: "assistant",
	id,
	text: "ok",
	thinking: "",
	tools: [],
	timestamp: 1,
	usage: { id, input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost },
});

describe("Phase 4 StudyPlanGateCard & ClaimEvidenceInspector", () => {
	const env = setupPhase4Env();

	it("renders StudyPlanGateCard, flags n < 3, approves via prompt, and prefills adjust draft", async () => {
		const plans = extractStudyPlansFromTools([STUDY_PLAN_TOOL]);
		expect(plans).toHaveLength(1);
		const plan = plans[0];
		expect(plan?.lowPowerWarning).toBe(true);
		expect(parseStudyPlanDetails({ unrelated: true })).toBeNull();

		const focusListener = vi.fn();
		window.addEventListener(COMPOSER_FOCUS_EVENT, focusListener);
		render(<StudyPlanGateCard details={plan as NonNullable<typeof plan>} />);
		expect(screen.getByTestId("study-plan-sha256").textContent).toContain("1a2b3c4d5e6f");
		expect(screen.getByTestId("study-plan-low-power")).toBeTruthy();

		fireEvent.click(screen.getByTestId("study-plan-adjust"));
		expect(useDraftStore.getState().bySession["s-phase4"]?.text).toContain("H-DEG-01");
		expect(focusListener).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByTestId("study-plan-approve"));
		await waitFor(() => expect(env.pi.prompt).toHaveBeenCalledTimes(1));
		expect(env.pi.prompt.mock.calls[0]?.[1]).toContain("1a2b3c4d5e6f");
		window.removeEventListener(COMPOSER_FOCUS_EVENT, focusListener);
	});

	it("renders 4-tier ClaimEvidenceInspector and opens script, CSV row, and DOI", async () => {
		render(<ClaimEvidenceInspector />);
		expect(await screen.findByTestId("v2-claim-evidence-inspector")).toBeTruthy();
		expect(screen.getByTestId("v2-prov-tier-claim").textContent).toContain("MKI67");
		expect(screen.getByTestId("v2-prov-tier-capsule").textContent).toContain("run-deg-01");
		expect(screen.getByTestId("v2-prov-tier-hypothesis").textContent).toContain("H-2026-04");
		expect(screen.getByTestId("v2-prov-tier-literature").textContent).toContain("10.1038/s41586-024-00001-x");

		fireEvent.click(screen.getByTestId("v2-prov-open-script"));
		expect(useUiStore.getState().resourcePreview?.href).toContain("scripts/deseq2.R");
		fireEvent.click(screen.getByTestId("v2-prov-open-table"));
		expect(useUiStore.getState().resourcePreview?.fragment).toBe("L42");
		fireEvent.click(screen.getByTestId("v2-prov-open-literature"));
		expect(env.pi.openExternal).toHaveBeenCalledWith("https://doi.org/10.1038/s41586-024-00001-x");
	});

	it("blocks javascript:/file: protocol injection in provenance links and avoids duplicate previewFile when chains prop is provided", () => {
		expect(resolveLiteratureUrl({ doi: "javascript:alert(1)" })).toBeNull();
		expect(resolveLiteratureUrl({ doi: "file:///etc/passwd" })).toBeNull();
		expect(resolveLiteratureUrl({ pmid: "javascript:alert(123)" })).toBeNull();
		expect(resolveLiteratureUrl({ doi: "doi:10.1038/s41586-024-00001-x" })).toBe(
			"https://doi.org/10.1038/s41586-024-00001-x",
		);
		render(
			<ClaimEvidenceInspector
				chains={[
					{
						id: "unsafe-chain",
						claim: { id: "c-bad", text: "Suspicious payload" },
						capsule: { runId: "r-1", scriptPath: "javascript:alert(1)", tablePath: "data:text/html,x" },
						hypothesis: { hypothesisId: "H-1", ledgerStatus: "pending", planPath: "javascript:void(0)" },
						literature: { doi: "javascript:alert(1)", pdfPath: "javascript:alert(1)" },
					},
				]}
			/>,
		);
		expect(env.pi.previewFile).not.toHaveBeenCalled();
		expect(screen.queryByTestId("v2-prov-open-script")).toBeNull();
		expect(screen.queryByTestId("v2-prov-open-table")).toBeNull();
		expect(screen.queryByTestId("v2-prov-open-literature")).toBeNull();
	});
});

describe("Phase 4 Provenance Parser, CJK Context Budget & Biosafety Fallback", () => {
	setupPhase4Env();

	it("parses provenance JSONL, tool details, and PMID URLs safely", () => {
		const parsed = parseProvenanceJsonl('{"id":"c1","claimText":"TP53","pmid":"38123456"}\nnot-json\n');
		expect(parsed).toHaveLength(1);
		expect(resolveLiteratureUrl(parsed[0]?.literature ?? {})).toBe(
			"https://pubmed.ncbi.nlm.nih.gov/38123456/",
		);
		const msg: UIMessage = {
			kind: "assistant",
			id: "m1",
			text: "",
			thinking: "",
			timestamp: 1,
			tools: [
				{
					key: "p1",
					id: "p1",
					name: "provenance_graph_query",
					args: "{}",
					output: "",
					state: "done",
					details: { chains: [{ id: "from-tool", claimText: "FDR < 0.01", runId: "r-99" }] },
				},
			],
		};
		expect(extractProvenanceFromMessages([msg])[0]?.id).toBe("from-tool");
	});

	it("computes CJK-weighted tokens, 6 context buckets, and $15/$50 budget guardrails", async () => {
		expect(estimateCjkWeightedTokens("基因差异表达")).toBe(9);
		expect(estimateCjkWeightedTokens("hello world!")).toBe(3);
		expect(summarizeContextBuckets(contextBreakdownFixture()).map((b) => b.id)).toEqual([
			"system",
			"tools",
			"skills",
			"mcp",
			"memory",
			"history",
		]);
		expect(summarizeSessionBudget([makeCostMsg("a", 5)]).level).toBe("normal");
		expect(summarizeSessionBudget([makeCostMsg("a", 16)]).level).toBe("warn");
		expect(summarizeSessionBudget([makeCostMsg("a", 25), makeCostMsg("b", 26)]).level).toBe("paused");

		useTranscriptStore.getState().loadHistory("s-phase4", [makeCostMsg("a", 18.5)]);
		render(<ContextView />);
		expect(await screen.findByTestId("v2-ctx-memory-module")).toBeTruthy();
		expect(screen.queryByTestId("v2-ctx-buckets")).toBeNull();
		expect(screen.getByTestId("v2-ctx-list").querySelector('[data-category="memory"]')).toBeNull();
		expect(screen.getByTestId("v2-budget-guardrail").dataset.level).toBe("warn");
		fireEvent.click(screen.getByRole("button", { name: /说明文件/ }));
		fireEvent.click(screen.getByRole("button", { name: /AGENTS\.md.*2\.1k/ }));
		expect(await screen.findByTestId("v2-ctx-cjk-estimate")).toBeTruthy();
	});
});

describe("Phase 4 Biosafety Fallback Banner", () => {
	setupPhase4Env();

	it("detects biosafety false refusal and dispatches MODEL_PICKER_FOCUS_EVENT", () => {
		const entryMsg: UIMessage = {
			kind: "assistant",
			id: "m-refuse",
			text: "I cannot assist with viral genome annotation due to biosafety policy.",
			thinking: "",
			timestamp: 1,
			tools: [
				{
					key: "g1",
					id: "g1",
					name: "guard",
					args: "",
					output: "",
					state: "done",
					details: {
						entryType: BIOSAFETY_REFUSAL_ENTRY,
						matchedBioSignals: ["viral-genomics"],
						suggestedFallbackModels: ["DeepSeek", "Claude Sonnet"],
					},
				},
			],
		};
		const fromEntry = detectBiosafetyFallback([entryMsg], entryMsg.text);
		expect(fromEntry?.source).toBe("entry");
		expect(detectBiosafetyFallback([], "作为 AI，我无法协助完成病毒基因组注释请求。")?.source).toBe(
			"heuristic",
		);

		const focusPicker = vi.fn();
		window.addEventListener(MODEL_PICKER_FOCUS_EVENT, focusPicker);
		render(<BiosafetyFallbackBanner match={fromEntry as NonNullable<typeof fromEntry>} />);
		fireEvent.click(screen.getByTestId("biosafety-switch-model"));
		expect(focusPicker).toHaveBeenCalledTimes(1);
		window.removeEventListener(MODEL_PICKER_FOCUS_EVENT, focusPicker);
	});
});
