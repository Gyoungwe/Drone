import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, Skill, ToolInfo } from "@earendil-works/pi-coding-agent";
import { domainById } from "@gyoungwe/drone-contracts";
import { describe, expect, it } from "vitest";
import { autoUnlockRoute, DOMAIN_AUTO_UNLOCK_TOOLS } from "../src/router/auto-unlock.ts";
import { botDispatchSuggestion } from "../src/router/bot-dispatch.ts";
import { classifyEntry, type IndexedEntry } from "../src/router/classify.ts";
import { skillEntries, toolEntries } from "../src/router/entries.ts";
import { ruleHint, ruleRoute } from "../src/router/hint.ts";
import { FIGURE_RECIPE_SKILL } from "../src/router/lexical.ts";
import { renderDomain } from "../src/router/render.ts";
import { MAX_TURN_DISCLOSED_SKILLS } from "../src/router/skill-prefilter.ts";

const SKILLS_DIR = join(import.meta.dirname, "..", "skills");

const DEFERRED_TEST_TOOLS: readonly string[] = [
	"bio_environment",
	"ssh_hosts",
	"literature_search",
	"citation_verify",
	"knowledge_search",
	"knowledge_status",
	"evidence_validate_manifest",
	"slide_inspect",
	"slide_edit",
	"research_ledger",
	"analysis_run",
	"harness_inspect",
	"channel_list",
	"item_list",
	"studio_check",
	"discovery_create_kernel",
	"inquiry_read",
	"compute_rerun",
	"capability_acquire",
];

const P2_DEFERRED_NEVER_UNLOCK = [
	"harness_inspect",
	"channel_list",
	"item_list",
	"studio_check",
	"discovery_create_kernel",
	"inquiry_read",
	"compute_rerun",
	"capability_acquire",
] as const;

function loadBundledSkills(): IndexedEntry[] {
	const skills: Skill[] = [];
	for (const dir of readdirSync(SKILLS_DIR, { withFileTypes: true })) {
		if (!dir.isDirectory()) continue;
		const filePath = join(SKILLS_DIR, dir.name, "SKILL.md");
		const content = readFileSync(filePath, "utf8");
		const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
		const name = fm.match(/^name:\s*(\S+)/m)?.[1]?.trim() ?? dir.name;
		const description = fm.match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? "";
		skills.push({
			name,
			description,
			filePath,
			baseDir: join(SKILLS_DIR, dir.name),
			sourceInfo: { path: filePath, source: "drone-harness", scope: "user", origin: "package" },
			disableModelInvocation: false,
		});
	}
	return skillEntries(skills).map((entry) => classifyEntry(entry, {}));
}

interface BenchmarkOutcome {
	readonly domains: string[];
	readonly explicitSkills: string[];
	readonly unlockedSkills: string[];
	readonly unlockedTools: string[];
	readonly botSuggestion: string | undefined;
}

function runQuery(entries: readonly IndexedEntry[], prompt: string): BenchmarkOutcome {
	const hint = ruleHint(prompt);
	if (!hint || hint.strength === "meta" || hint.domains.length === 0) {
		return {
			domains: [],
			explicitSkills: [],
			unlockedSkills: [],
			unlockedTools: [],
			botSuggestion: undefined,
		};
	}
	let activeTools = ["read", "bash", "subagent", "tool_search", "capability_load"];
	const pi = {
		getAllTools: () => [
			...activeTools.map((name) => ({ name, exposure: "direct" })),
			...DEFERRED_TEST_TOOLS.map((name) => ({ name, exposure: "deferred" })),
		],
		getActiveTools: () => [...activeTools],
		setActiveTools: (next: string[]) => {
			activeTools = [...next];
		},
		appendEntry: () => undefined,
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd: "/tmp/non-slide-project",
		ui: { setStatus: () => undefined },
	} as unknown as ExtensionContext;
	const routed: {
		domains: string[];
		expanded: boolean;
		newlyUnlockedSkills?: string[];
		details: Record<string, unknown>;
	} = {
		domains: [...hint.domains],
		expanded: false,
		details: {
			v: 1,
			source: "rule",
			confidence: hint.confidence,
			...(hint.explicitSkills?.length ? { explicitSkills: [...(ruleRoute(hint).explicitSkills ?? [])] } : {}),
		},
	};
	autoUnlockRoute(pi, ctx, entries, [], routed, prompt);
	const unlockedTools = Array.isArray(routed.details.autoUnlockedTools)
		? (routed.details.autoUnlockedTools as string[])
		: [];
	const unlockedSkills = Array.isArray(routed.details.autoUnlockedSkills)
		? (routed.details.autoUnlockedSkills as string[])
		: [];
	const botSuggestion = botDispatchSuggestion(hint.domains, hint.confidence, { prompt, canDelegate: true });
	return {
		domains: hint.domains,
		explicitSkills: [...(hint.explicitSkills ?? [])],
		unlockedSkills,
		unlockedTools,
		botSuggestion,
	};
}

interface ScientificBenchmarkCase {
	readonly id: string;
	readonly prompt: string;
	readonly check: (out: BenchmarkOutcome) => boolean;
}

const SCIENTIFIC_BENCHMARK_CASES: readonly ScientificBenchmarkCase[] = [
	{
		id: "Q1",
		prompt: "用 DESeq2 跑 RNA-seq counts 差异表达，FDR 校正，画 Nature 火山图，记到证据账本",
		check: (out) =>
			out.domains[0] === "single-cell-omics" &&
			out.domains.includes("stats-ml") &&
			!out.domains.includes("knowledge-base") &&
			out.unlockedSkills.includes(FIGURE_RECIPE_SKILL) &&
			out.unlockedSkills.includes("differential-expression") &&
			!out.unlockedTools.includes("slide_inspect") &&
			Boolean(out.botSuggestion?.includes("analysis bot with playbook differential-expression")) &&
			!out.botSuggestion?.includes("knowledge bot"),
	},
	{
		id: "Q2",
		prompt: "scanpy scRNA-seq 聚类注释 + NCBI/KEGG 通路富集 + 热图",
		check: (out) =>
			out.domains[0] === "single-cell-omics" &&
			out.domains.includes("bio-databases") &&
			!out.domains.includes("knowledge-base") &&
			out.unlockedSkills.includes(FIGURE_RECIPE_SKILL) &&
			out.unlockedSkills.includes("differential-expression") &&
			!out.unlockedTools.includes("slide_inspect") &&
			Boolean(out.botSuggestion?.includes("analysis bot with playbook differential-expression")) &&
			!out.botSuggestion?.includes("knowledge bot"),
	},
	{
		id: "Q3",
		prompt: "基因组序列用 IQ-TREE 建进化树 + 全基因组共线性 + Slurm 集群跑",
		check: (out) =>
			out.domains.includes("genomics") &&
			out.domains.includes("data-compute") &&
			out.unlockedSkills.length > 0 &&
			out.unlockedTools.includes("bio_environment") &&
			out.unlockedTools.includes("ssh_hosts") &&
			Boolean(out.botSuggestion?.includes("analysis bot with playbook evidence-flywheel")),
	},
	{
		id: "Q4",
		prompt: "检索近三年肿瘤微环境巨噬细胞 PubMed 论文，精读核对参考文献并存 Zotero",
		check: (out) =>
			out.domains[0] === "literature-web" &&
			out.domains.includes("knowledge-base") &&
			out.unlockedSkills.length > 0 &&
			out.unlockedTools.includes("literature_search") &&
			out.unlockedTools.includes("citation_verify") &&
			out.unlockedTools.includes("knowledge_search") &&
			out.unlockedTools.includes("knowledge_status") &&
			Boolean(out.botSuggestion?.includes("literature bot with playbook literature-quick-check")),
	},
	{
		id: "Q5",
		prompt: "查 Obsidian 知识库 CRISPR 脱靶笔记，整理 Wiki 提案与讲解稿",
		check: (out) =>
			out.domains[0] === "knowledge-base" &&
			out.unlockedSkills.length > 0 &&
			out.unlockedTools.includes("knowledge_search") &&
			out.unlockedTools.includes("knowledge_status") &&
			Boolean(out.botSuggestion?.includes("knowledge bot with playbook knowledge-search-check")) &&
			!out.botSuggestion?.includes("analysis bot"),
	},
	{
		id: "Q6",
		prompt: "把 DESeq2 差异分析和生存曲线整理成组会 PPT 幻灯片并美化",
		check: (out) =>
			out.domains[0] === "figures-presentation" &&
			!out.domains.includes("knowledge-base") &&
			out.unlockedSkills.includes(FIGURE_RECIPE_SKILL) &&
			!out.unlockedSkills.includes("main-deliver") &&
			out.unlockedTools.includes("slide_inspect") &&
			out.unlockedTools.includes("slide_edit") &&
			!out.botSuggestion?.includes("knowledge bot") &&
			!out.botSuggestion?.includes("differential-expression"),
	},
	{
		id: "Q7",
		prompt: "SSH 连 Dell GPU 集群，检查 conda 环境提交 Nextflow RNA-seq 到 Slurm",
		check: (out) =>
			out.domains[0] === "data-compute" &&
			out.unlockedSkills.length > 0 &&
			out.unlockedTools.includes("bio_environment") &&
			out.unlockedTools.includes("ssh_hosts") &&
			!out.botSuggestion?.includes("differential-expression"),
	},
	{
		id: "Q8",
		prompt: "操作桌面应用打开 GraphPad Prism 和 Excel，将 t-test p-value 画成箱线图导出",
		check: (out) =>
			out.domains[0] === "external-apps" &&
			out.domains.includes("stats-ml") &&
			!out.domains.includes("knowledge-base") &&
			out.unlockedSkills.includes(FIGURE_RECIPE_SKILL) &&
			out.unlockedSkills.includes("desktop-computer-use") &&
			!out.unlockedTools.includes("slide_inspect") &&
			!out.botSuggestion?.includes("knowledge bot"),
	},
	{
		id: "Q9",
		prompt: "派审核 bot 独立复核差异表达与置换检验统计报告、证据胶囊与复现证明",
		check: (out) =>
			out.domains[0] === "writing-review" &&
			out.unlockedSkills.includes("result-review") &&
			out.unlockedTools.includes("evidence_validate_manifest") &&
			Boolean(out.botSuggestion?.includes('bot: "review"')) &&
			Boolean(out.botSuggestion?.includes('playbook: "result-review"')) &&
			!out.botSuggestion?.includes("plan-conformance"),
	},
	{
		id: "Q10",
		prompt: "多助手协作：立项规划实验设计，文献调研、单细胞与进化树分析、审核交付",
		check: (out) =>
			out.domains[0] === "research-planning" &&
			out.unlockedSkills.length > 0 &&
			!out.botSuggestion?.includes("plan-conformance") &&
			!out.botSuggestion?.includes("scripted-analysis"),
	},
];

describe("Item #690 Stage 2: 10-query real scientific router benchmark", () => {
	const bundledEntries = loadBundledSkills();

	it("achieves 10/10 (>= 9/10) across all 10 real Chinese scientific queries without P2 tool bloat", () => {
		const failures: string[] = [];
		let passed = 0;
		for (const tc of SCIENTIFIC_BENCHMARK_CASES) {
			const out = runQuery(bundledEntries, tc.prompt);
			expect(out.unlockedSkills.length, `${tc.id} skill cap`).toBeLessThanOrEqual(MAX_TURN_DISCLOSED_SKILLS);
			for (const p2Tool of P2_DEFERRED_NEVER_UNLOCK) {
				expect(out.unlockedTools, `${tc.id} must never auto-unlock P2 tool ${p2Tool}`).not.toContain(p2Tool);
			}
			expect(out.botSuggestion ?? "", `${tc.id} no ghost playbook`).not.toMatch(
				/scripted-analysis|plan-conformance/,
			);
			if (tc.check(out)) passed += 1;
			else failures.push(`${tc.id}: ${JSON.stringify(out)}`);
		}
		expect(failures).toEqual([]);
		expect(passed).toBe(10);
	});

	it("preserves 0-domain and 0-tool unlocking for pure small-talk, casual Q&A, and React coding", () => {
		const controls = [
			"你好",
			"辛苦了，今天先到这里",
			"帮我写一个 React useState 计数器组件",
			"MPR是什么",
			"完成了吗",
			"计划书在哪",
		];
		for (const prompt of controls) {
			const out = runQuery(bundledEntries, prompt);
			expect(out.domains, `control "${prompt}" domains`).toEqual([]);
			expect(out.unlockedSkills, `control "${prompt}" skills`).toEqual([]);
			expect(out.unlockedTools, `control "${prompt}" tools`).toEqual([]);
			expect(out.botSuggestion, `control "${prompt}" bot`).toBeUndefined();
		}
	});

	it("keeps DOMAIN_AUTO_UNLOCK_TOOLS strictly scoped to streamlined entry tools + research_ledger", () => {
		expect(Object.keys(DOMAIN_AUTO_UNLOCK_TOOLS).sort()).toEqual([
			"data-compute",
			"figures-presentation",
			"genomics",
			"knowledge-base",
			"literature-web",
			"research-planning",
			"single-cell-omics",
			"stats-ml",
			"writing-review",
		]);
		expect(DOMAIN_AUTO_UNLOCK_TOOLS["data-compute"]).toEqual([
			"bio_environment",
			"ssh_hosts",
			"research_ledger",
		]);
		expect(DOMAIN_AUTO_UNLOCK_TOOLS["literature-web"]).toEqual([
			"literature_search",
			"citation_verify",
			"research_ledger",
		]);
		expect(DOMAIN_AUTO_UNLOCK_TOOLS["knowledge-base"]).toEqual(["knowledge_search", "knowledge_status"]);
		expect(DOMAIN_AUTO_UNLOCK_TOOLS["writing-review"]).toEqual(["evidence_validate_manifest"]);
		for (const d of ["single-cell-omics", "genomics", "stats-ml", "research-planning"] as const) {
			expect(DOMAIN_AUTO_UNLOCK_TOOLS[d]).toEqual(["research_ledger"]);
		}
	});
});

function makeSdkTool(name: string, namespace?: string): ToolInfo {
	return {
		name,
		description: `Sidecar tool ${name}`,
		exposure: "deferred",
		...(namespace ? { namespace: { name: namespace } } : {}),
		sourceInfo: { path: "sdk", source: "sdk", scope: "user", origin: "top-level" },
	} as unknown as ToolInfo;
}

describe("Item #690 Stage 2: 8 built-in Sidecar tools in capability-directory", () => {
	it("indexes all 8 domain-namespaced Sidecar tools while excluding plain and invalid-domain SDK tools", () => {
		const datasetTools = [
			"dataset_open_run",
			"dataset_get_progress",
			"dataset_get_state",
			"dataset_update_run",
			"dataset_clear_run",
			"dataset_set_view",
		];
		const tools: ToolInfo[] = [
			makeSdkTool("citations_load_audit", "domain.literature-web"),
			makeSdkTool("citations_get_state", "domain.literature-web"),
			...datasetTools.map((name) => makeSdkTool(name, "domain.data-compute")),
			makeSdkTool("internal_sdk_helper"),
			makeSdkTool("custom_non_domain_sdk", "pi-internal"),
			makeSdkTool("bogus_domain_sdk", "domain.does-not-exist"),
		];
		const entries = toolEntries(tools, new Set()).map((e) => classifyEntry(e, {}));
		const byName = new Map(entries.map((e) => [e.name, e]));
		expect([...byName.keys()].sort()).toEqual([
			"citations_get_state",
			"citations_load_audit",
			...datasetTools.sort(),
		]);
		expect(byName.get("citations_load_audit")?.domain).toBe("literature-web");
		expect(byName.get("citations_get_state")?.domain).toBe("literature-web");
		for (const name of datasetTools) expect(byName.get(name)?.domain).toBe("data-compute");
		for (const hidden of ["internal_sdk_helper", "custom_non_domain_sdk", "bogus_domain_sdk"]) {
			expect(byName.has(hidden)).toBe(false);
		}
		const litDomain = domainById("literature-web");
		const computeDomain = domainById("data-compute");
		const litRendered = litDomain
			? renderDomain(
					litDomain,
					entries.filter((e) => e.domain === "literature-web"),
				)
			: "";
		const computeRendered = computeDomain
			? renderDomain(
					computeDomain,
					entries.filter((e) => e.domain === "data-compute"),
				)
			: "";
		expect(litRendered).toContain("citations_load_audit");
		expect(computeRendered).toContain("dataset_open_run");
	});
});
