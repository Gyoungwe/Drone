import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import {
	createDroneToolSearchExtension,
	DRONE_TOOL_SEARCH_MAX_LIMIT,
} from "../../services/tool-search-wrapper";
import {
	createAgentSession,
	createCodemodeExtension,
	createEventBus,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "../../session-engine/sdk";

const TOOLUNIVERSE_COUNT = 1000;
const BIOMCP_COUNT = 60;
const TOTAL_EXTERNAL_TOOLS = TOOLUNIVERSE_COUNT + BIOMCP_COUNT;

const TU_DOMAINS = [
	"genomics",
	"proteomics",
	"cheminformatics",
	"clinical_trials",
	"literature",
	"pharmacology",
	"pathways",
	"structural_biology",
	"metabolomics",
	"toxicology",
] as const;

const BIOMCP_TOPICS = [
	"variant_query",
	"gene_lookup",
	"clinical_trial_search",
	"article_search",
	"drug_interaction",
	"disease_ontology",
] as const;

const SEARCH_QUERIES = [
	"mcp__biomcp__variant_query_01",
	"mcp__tooluniverse__tu_0042_proteomics",
	"biomcp clinical trial search",
	"tooluniverse cheminformatics workflow",
	"tooluniverse genomics analysis",
	"biomcp drug interaction",
	"tooluniverse structural biology",
	"biomcp gene lookup",
	"tooluniverse toxicology",
	"tooluniverse metabolomics",
] as const;

type BenchExposure = "direct" | "deferred" | "codemode";

interface ToolSpec {
	readonly name: string;
	readonly label: string;
	readonly description: string;
	readonly exposure: BenchExposure;
}

const tempDirs: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function buildScientificToolCatalog(mode: "none" | BenchExposure): ToolSpec[] {
	if (mode === "none") return [];
	const bioExposure: BenchExposure = mode === "codemode" ? "deferred" : mode;
	const specs: ToolSpec[] = [];
	for (let idx = 1; idx <= TOOLUNIVERSE_COUNT; idx++) {
		const domain = TU_DOMAINS[(idx - 1) % TU_DOMAINS.length] ?? "genomics";
		const padded = String(idx).padStart(4, "0");
		specs.push({
			name: `mcp__tooluniverse__tu_${padded}_${domain}`,
			label: `ToolUniverse ${padded} ${domain}`,
			description: `Run ToolUniverse ${domain} scientific analysis workflow #${padded} with structured query and organism filter.`,
			exposure: mode,
		});
	}
	for (let idx = 1; idx <= BIOMCP_COUNT; idx++) {
		const topic = BIOMCP_TOPICS[(idx - 1) % BIOMCP_TOPICS.length] ?? "variant_query";
		const padded = String(idx).padStart(2, "0");
		specs.push({
			name: `mcp__biomcp__${topic}_${padded}`,
			label: `BioMCP ${topic} ${padded}`,
			description: `Query BioMCP biomedical database for ${topic.replaceAll("_", " ")} cohort #${padded}.`,
			exposure: bioExposure,
		});
	}
	return specs;
}

const TOOL_PARAMETERS = {
	type: "object",
	properties: {
		query: { type: "string", description: "Primary biological or chemical entity identifier" },
		organism: { type: "string", description: "Optional NCBI taxonomy or species filter" },
		limit: { type: "number", description: "Maximum records to return" },
	},
	required: ["query"],
} as const;

function createCatalogExtension(
	specs: readonly ToolSpec[],
	onBeforeStart?: (force: unknown) => void,
	executedCalls?: Array<{ name: string; params: unknown }>,
): ExtensionFactory {
	return (pi) => {
		if (onBeforeStart) {
			pi.on("before_agent_start", (event) => {
				onBeforeStart((event as { forceSystemPrompt?: unknown }).forceSystemPrompt);
				return undefined;
			});
		}
		for (const spec of specs) {
			pi.registerTool({
				name: spec.name,
				label: spec.label,
				description: spec.description,
				exposure: spec.exposure,
				parameters: TOOL_PARAMETERS as never,
				execute: async (_id, params) => {
					executedCalls?.push({ name: spec.name, params });
					return {
						content: [{ type: "text", text: JSON.stringify({ tool: spec.name, params }) }],
						details: { tool: spec.name },
					};
				},
			});
		}
	};
}

function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

function percentile(values: readonly number[], pct: number): number {
	if (!values.length) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
	return Number((sorted[rank] ?? 0).toFixed(2));
}

async function openBenchSession(mode: "none" | BenchExposure, shared?: { cwd: string; agentDir: string }) {
	const cwd = shared?.cwd ?? makeTempDir(`codemode-bench-${mode}-cwd-`);
	const agentDir = shared?.agentDir ?? makeTempDir(`codemode-bench-${mode}-agent-`);
	let observedForceSystemPrompt: unknown = Symbol("unset");
	const executedCalls: Array<{ name: string; params: unknown }> = [];
	const settingsManager = SettingsManager.inMemory();
	const t0 = performance.now();
	const catalogExt = createCatalogExtension(
		buildScientificToolCatalog(mode),
		(force) => {
			observedForceSystemPrompt = force;
		},
		executedCalls,
	);
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		eventBus: createEventBus(),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		extensionFactories: [createCodemodeExtension(), createDroneToolSearchExtension(), catalogExt],
	});
	await loader.reload();
	const faux = fauxProvider({ provider: "bench-faux", tokensPerSecond: 0 });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		model: faux.getModel(),
		modelRuntime,
		tools: ["+tool_search", "+codemode"],
		resourceLoader: loader,
		settingsManager,
		sessionManager: SessionManager.inMemory(cwd),
	});
	await session.bindExtensions({});
	const startupMs = performance.now() - t0;
	const activeSet = new Set(session.getActiveToolNames());
	const activeSchemasJson = JSON.stringify(
		session
			.getAllTools()
			.filter((t) => activeSet.has(t.name))
			.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
	);
	return {
		session,
		faux,
		startupMs,
		systemPromptChars: session.systemPrompt.length,
		systemPromptTokens: estimateTokens(session.systemPrompt),
		activeToolCount: activeSet.size,
		totalRegisteredTools: session.getAllTools().length,
		activeSchemaTokens: estimateTokens(activeSchemasJson),
		executedCalls,
		getForceSystemPrompt: () => observedForceSystemPrompt,
	};
}

it("keeps resident system prompt token delta === 0 and constant active tools vs direct explosion", async () => {
	const shared = {
		cwd: makeTempDir("codemode-bench-shared-cwd-"),
		agentDir: makeTempDir("codemode-bench-shared-agent-"),
	};
	const [baseline, direct, deferred, codemode] = await Promise.all([
		openBenchSession("none", shared),
		openBenchSession("direct", shared),
		openBenchSession("deferred", shared),
		openBenchSession("codemode", shared),
	]);
	try {
		expect(direct.totalRegisteredTools - baseline.totalRegisteredTools).toBe(TOTAL_EXTERNAL_TOOLS);
		expect(deferred.totalRegisteredTools - baseline.totalRegisteredTools).toBe(TOTAL_EXTERNAL_TOOLS);
		expect(codemode.totalRegisteredTools - baseline.totalRegisteredTools).toBe(TOTAL_EXTERNAL_TOOLS);
		expect(deferred.systemPromptChars - baseline.systemPromptChars).toBe(0);
		expect(codemode.systemPromptChars - baseline.systemPromptChars).toBe(0);
		expect(deferred.systemPromptTokens - baseline.systemPromptTokens).toBe(0);
		expect(codemode.systemPromptTokens - baseline.systemPromptTokens).toBe(0);
		expect(direct.activeToolCount - baseline.activeToolCount).toBe(TOTAL_EXTERNAL_TOOLS);
		expect(deferred.activeToolCount).toBe(baseline.activeToolCount);
		expect(codemode.activeToolCount).toBe(baseline.activeToolCount);
		expect(direct.activeSchemaTokens).toBeGreaterThan(codemode.activeSchemaTokens * 20);
		codemode.faux.setResponses([fauxAssistantMessage("ready")]);
		await codemode.session.prompt("ping");
		expect(codemode.getForceSystemPrompt()).toBeUndefined();
	} finally {
		for (const item of [baseline, direct, deferred, codemode]) item.session.dispose();
	}
}, 30_000);

it("measures p50/p95 startup, on-demand tool_search retrieval, and codemode execution over 1,060 tools", async () => {
	const startupSamples: number[] = [];
	let lastBench: Awaited<ReturnType<typeof openBenchSession>> | undefined;
	for (let i = 0; i < 5; i++) {
		const run = await openBenchSession("codemode");
		startupSamples.push(run.startupMs);
		if (i < 4) run.session.dispose();
		else lastBench = run;
	}
	if (!lastBench) throw new Error("Expected benchmark session");
	const searchLatencies: number[] = [];
	try {
		const baseActive = lastBench.session.getActiveToolNames().length;
		for (const query of SEARCH_QUERIES) {
			lastBench.faux.setResponses([
				fauxAssistantMessage(fauxToolCall("tool_search", { query }), { stopReason: "toolUse" }),
				fauxAssistantMessage("ok"),
			]);
			const t0 = performance.now();
			await lastBench.session.prompt(`find ${query}`);
			searchLatencies.push(performance.now() - t0);
		}
		const afterSearchActive = lastBench.session.getActiveToolNames();
		expect(afterSearchActive).toContain("mcp__biomcp__variant_query_01");
		expect(afterSearchActive).toContain("mcp__tooluniverse__tu_0042_proteomics");
		expect(afterSearchActive.length - baseActive).toBeLessThanOrEqual(
			SEARCH_QUERIES.length * DRONE_TOOL_SEARCH_MAX_LIMIT,
		);
		const code = [
			"const [tu, bio] = await Promise.all([",
			'  tools.mcp__tooluniverse__tu_0042_proteomics({ query: "TP53" }),',
			'  tools.mcp__biomcp__variant_query_01({ query: "BRAF V600E" }),',
			"]);",
			"return { tu, bio };",
		].join("\n");
		lastBench.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("codemode", { code }), { stopReason: "toolUse" }),
			fauxAssistantMessage("codemode done"),
		]);
		await lastBench.session.prompt("execute codemode batch");
		expect(lastBench.executedCalls).toEqual(
			expect.arrayContaining([
				{ name: "mcp__tooluniverse__tu_0042_proteomics", params: { query: "TP53" } },
				{ name: "mcp__biomcp__variant_query_01", params: { query: "BRAF V600E" } },
			]),
		);
		expect(percentile(startupSamples, 95)).toBeGreaterThan(0);
		expect(percentile(searchLatencies, 95)).toBeGreaterThan(0);
	} finally {
		lastBench.session.dispose();
	}
}, 30_000);
