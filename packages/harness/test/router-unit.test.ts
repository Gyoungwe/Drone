import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import { DOMAIN_IDS, DOMAINS } from "@gyoungwe/drone-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AVAILABLE_BOT_ROUTES, botDispatchSuggestion, domainToBotRoute } from "../src/router/bot-dispatch.ts";
import { classifyEntry, type IndexedEntry, needsModelDomain } from "../src/router/classify.ts";
import type { CapabilityEntry } from "../src/router/entries.ts";
import { expandDomains } from "../src/router/expand.ts";
import { namedSkills, ruleHint } from "../src/router/hint.ts";
import {
	LOCAL_RECALL_COLD_START_BUDGET_MS,
	LOCAL_RECALL_COLD_START_TIMEOUT_MS,
	LOCAL_RECALL_TIMEOUT_MS,
	PRE_TURN_RECALL_BUDGET_MS,
	RECALL_TIMEOUT_MS,
	runPreTurnRecall,
} from "../src/router/recall-hooks.ts";
import {
	DOMAIN_TOKEN_BUDGET,
	directoryDescription,
	estimateTokens,
	LEVEL0_TOKEN_BUDGET,
	renderDomain,
} from "../src/router/render.ts";
import { indexFile, persistIndex, readIndex } from "../src/router/store.ts";
import { type PollWatcher, startPolling, watchedPaths } from "../src/router/watch.ts";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function tempDir(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "drone-harness-unit-"));
	roots.push(root);
	return root;
}

function raw(fields: Partial<CapabilityEntry> & { name: string }): CapabilityEntry {
	const kind = fields.kind ?? "skill";
	return {
		key: `${kind}:${fields.name}`,
		kind,
		description: "",
		origin: "local",
		scope: "user",
		tools: [],
		fingerprint: fields.name,
		...fields,
	};
}

function indexed(count: number, domain: string, descriptionLength = 300): IndexedEntry[] {
	return Array.from({ length: count }, (_, i) =>
		classifyEntry(
			raw({
				name: `skill-${domain}-${i}`,
				description: `单细胞分析步骤说明${"x".repeat(descriptionLength)}`,
				path: `/very/long/path/to/skills/skill-${domain}-${i}/SKILL.md`,
				declaredDomain: domain,
			}),
			{},
		),
	);
}

describe("rule-layer classification", () => {
	it("prefers declared domain, then override, then rules, then fallback", () => {
		expect(classifyEntry(raw({ name: "a", declaredDomain: "figures-presentation" }), {}).domainSource).toBe(
			"declared",
		);
		const overridden = classifyEntry(raw({ name: "b" }), { "skill:b": "knowledge-base" });
		expect([overridden.domain, overridden.domainSource]).toEqual(["knowledge-base", "override"]);
		const ruled = classifyEntry(
			raw({ name: "scanpy-clustering", description: "Single-cell clustering" }),
			{},
		);
		expect([ruled.domain, ruled.domainSource]).toEqual(["single-cell-omics", "rule"]);
		expect(classifyEntry(raw({ name: "zz", kind: "mcp" }), {}).domain).toBe("external-apps");
		expect(classifyEntry(raw({ name: "zz" }), {}).domain).toBe("other");
	});
	it("ignores declared domains outside the table", () => {
		const bogusEntry = raw({ name: "q", declaredDomain: "bogus" });
		const classified = classifyEntry(bogusEntry, {});
		expect(classified.domainSource).not.toBe("declared");
		expect(classified.diagnostics).toEqual(['unknown declared domain "bogus"']);
		expect(needsModelDomain(bogusEntry, {})).toBe(true);
	});
	it("maps aliased declared domain 'studio' to 'lab-engineering' without diagnostics", () => {
		const studioEntry = raw({ name: "studio-create", declaredDomain: "studio" });
		const classified = classifyEntry(studioEntry, {});
		expect(classified.domain).toBe("lab-engineering");
		expect(classified.domainSource).toBe("declared");
		expect(classified.diagnostics).toBeUndefined();
		expect(needsModelDomain(studioEntry, {})).toBe(false);

		const padded = classifyEntry(raw({ name: "studio-padded", declaredDomain: "  Studio  " }), {});
		expect(padded.domain).toBe("lab-engineering");
		expect(padded.domainSource).toBe("declared");
		expect(padded.diagnostics).toBeUndefined();
	});
	it("rejects whitespace-only and prototype-key declared domains with diagnostics", () => {
		for (const bad of ["   ", "toString", "constructor"]) {
			const entry = raw({ name: `bad-${bad.trim() || "blank"}`, declaredDomain: bad });
			const classified = classifyEntry(entry, {});
			expect(classified.domainSource).not.toBe("declared");
			expect(classified.diagnostics).toEqual([`unknown declared domain "${bad}"`]);
			expect(needsModelDomain(entry, {})).toBe(true);
		}
	});
});

describe("token budgets", () => {
	it("keeps level 0 (the directory skill as Pi lists it) within 400 tokens", () => {
		const entries = DOMAINS.flatMap((domain) => indexed(14, domain.id, 40));
		const listed = formatSkillsForPrompt([
			{
				name: "capability-directory",
				description: directoryDescription(entries),
				filePath: "/home/user/.pi/agent/drone/capability-index/skill/capability-directory/SKILL.md",
				baseDir: "/home/user/.pi/agent/drone/capability-index/skill/capability-directory",
				sourceInfo: { path: "x", source: "drone-harness", scope: "temporary", origin: "top-level" },
				disableModelInvocation: false,
			},
		]);
		expect(estimateTokens(listed)).toBeLessThanOrEqual(LEVEL0_TOKEN_BUDGET);
	});
	it("trims one domain's expansion to 1,200 tokens and says how many were left out", () => {
		const entries = indexed(60, "single-cell-omics");
		const domain = DOMAINS[0];
		if (!domain) throw new Error("domain table is empty");
		const text = renderDomain(domain, entries);
		expect(estimateTokens(text)).toBeLessThanOrEqual(DOMAIN_TOKEN_BUDGET);
		expect(text).toMatch(/more entries omitted/);
		expect(renderDomain(domain, indexed(3, "single-cell-omics"))).not.toMatch(/omitted/);
	});
});

describe("index store", () => {
	it("writes atomically, leaves no temp files and skips rewrites when nothing changed", async () => {
		const dir = await tempDir();
		const first = await persistIndex(dir, indexed(2, "figures-presentation"));
		expect(first.change.added).toBe(2);
		const mtime = statSync(indexFile(dir)).mtimeMs;
		const second = await persistIndex(dir, indexed(2, "figures-presentation"));
		expect(second.change).toMatchObject({ added: 0, changed: 0, removed: 0 });
		expect(statSync(indexFile(dir)).mtimeMs).toBe(mtime);
		expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
		expect(existsSync(join(dir, "domains", "figures-presentation.md"))).toBe(true);
		expect(existsSync(join(dir, "skill", "capability-directory", "SKILL.md"))).toBe(true);
	});
	it("quarantines a corrupt index instead of failing or silently overwriting it", async () => {
		const dir = await tempDir();
		await mkdir(dir, { recursive: true });
		await writeFile(indexFile(dir), "{not json");
		expect(await readIndex(dir)).toBeUndefined();
		expect(readdirSync(dir).some((name) => name.startsWith("index.json.corrupt-"))).toBe(true);
	});
	it("two sessions reading the same corrupt index both rebuild; only one moves it aside", async () => {
		const dir = await tempDir();
		await mkdir(dir, { recursive: true });
		await writeFile(indexFile(dir), "{not json");
		expect(await Promise.all([readIndex(dir), readIndex(dir)])).toEqual([undefined, undefined]);
		expect(readdirSync(dir).filter((name) => name.startsWith("index.json.corrupt-"))).toHaveLength(1);
	});
	it("keeps another process's skills while their SKILL.md exists, and keeps project skills out", async () => {
		const dir = await tempDir();
		const other = join(dir, "other", "SKILL.md");
		await mkdir(join(dir, "other"));
		await writeFile(other, "---\nname: other-skill\ndescription: x\n---\n");
		const otherEntry = classifyEntry(raw({ name: "other-skill", path: other }), {});
		const gone = classifyEntry(raw({ name: "gone-skill", path: join(dir, "missing", "SKILL.md") }), {});
		await persistIndex(dir, [otherEntry, gone]);
		const project = classifyEntry(raw({ name: "project-skill", scope: "project" }), {});
		const { index } = await persistIndex(dir, [project]);
		expect(index.entries.map((entry) => entry.name)).toEqual(["other-skill"]);
	});
});

describe("per-turn rules and named skills", () => {
	it("gives a confident hint for a specific topic and a weak one for broad words", () => {
		expect(ruleHint("帮我做单细胞聚类")).toMatchObject({
			domains: ["single-cell-omics"],
			confidence: 0.9,
			strength: "strong",
		});
		expect(ruleHint("画一个图表")).toMatchObject({ confidence: 0.5, strength: "weak" });
		expect(ruleHint("你好")).toBeUndefined();
	});
	it("finds /skill:x, Pi's expanded skill block and written-out names, not text inside the skill body", () => {
		const entries = [
			indexed(1, "figures-presentation")[0],
			classifyEntry(raw({ name: "volcano-plot" }), {}),
		].flatMap((entry) => (entry ? [entry] : []));
		expect(namedSkills("/skill:volcano-plot now", entries).map((e) => e.name)).toEqual(["volcano-plot"]);
		const expanded =
			'<skill name="volcano-plot" location="/x/SKILL.md">\nsee skill-figures-presentation-0\n</skill>\n\nhi';
		expect(namedSkills(expanded, entries).map((e) => e.name)).toEqual(["volcano-plot"]);
		expect(namedSkills("use skill-figures-presentation-0 please", entries).map((e) => e.name)).toEqual([
			"skill-figures-presentation-0",
		]);
	});
});

describe("index upkeep polling", () => {
	it("polls each path with fs.watchFile and stops cleanly", () => {
		const watcher: PollWatcher = { watchFile: vi.fn(), unwatchFile: vi.fn() };
		const paths = watchedPaths("/agent", "/project", "/home");
		const stop = startPolling(paths, 45_000, watcher, () => undefined);
		expect(watcher.watchFile).toHaveBeenCalledTimes(paths.length);
		for (const call of vi.mocked(watcher.watchFile).mock.calls)
			expect(call[1]).toEqual({ interval: 45_000, persistent: false });
		stop();
		expect(watcher.unwatchFile).toHaveBeenCalledTimes(paths.length);
	});
	it("never uses recursive fs.watch or a file-watching library", () => {
		const dir = join(import.meta.dirname, "..", "src");
		const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) =>
			name.endsWith(".ts"),
		);
		const source = files.map((name) => readFileSync(join(dir, name), "utf8")).join("\n");
		expect(source).not.toMatch(
			/\bfs\.watch\(|\bwatch\(\s*[^)]*recursive|chokidar|from "node:fs\/promises".*\bwatch\b/,
		);
		expect(source).not.toMatch(/import\s*\{[^}]*\bwatch\b[^}]*\}\s*from\s*"node:fs"/);
	});
});

describe("bot dispatch routing (P0-4)", () => {
	it("routes single-cell-omics to differential-expression and genomics to evidence-flywheel", () => {
		expect(domainToBotRoute(["single-cell-omics"])).toBe("analysis/differential-expression");
		expect(domainToBotRoute(["genomics"])).toBe("analysis/evidence-flywheel");
		expect(domainToBotRoute(["genomics"])).not.toBe("analysis/differential-expression");
		expect(domainToBotRoute(["literature-web"])).toBe("literature/literature-quick-check");
		expect(domainToBotRoute(["knowledge-base"])).toBe("knowledge/knowledge-search-check");
		expect(domainToBotRoute(["writing-review"])).toBe("none");
		expect(domainToBotRoute(["writing-review"], "按基金申请格式撰写研究计划，不含结果")).toBe("none");
		expect(domainToBotRoute(["writing-review"], "请对当前差异表达结果表做完整复核与终审检查")).toBe(
			"review/result-review",
		);
		expect(botDispatchSuggestion(["single-cell-omics"], 0.9)).toContain(
			"analysis bot with playbook differential-expression",
		);
		expect(botDispatchSuggestion(["genomics"], 0.9)).toContain(
			"analysis bot with playbook evidence-flywheel",
		);
	});
	it("maps every routed playbook to a real harness skill and returns none for unmapped domains", () => {
		const skillsRoot = join(import.meta.dirname, "..", "skills");
		for (const route of AVAILABLE_BOT_ROUTES.split(", ")) {
			const [, playbook] = route.split("/");
			expect(playbook).toBeTruthy();
			expect(existsSync(join(skillsRoot, playbook ?? "", "SKILL.md"))).toBe(true);
		}
		const mapped = new Set(["literature-web", "knowledge-base", "single-cell-omics", "genomics"]);
		for (const domainId of DOMAIN_IDS) {
			if (mapped.has(domainId)) {
				expect(domainToBotRoute([domainId])).not.toBe("none");
			} else {
				expect(domainToBotRoute([domainId])).toBe("none");
				expect(botDispatchSuggestion([domainId])).toBeUndefined();
			}
		}
	});
});

describe("capability_load query-only skill unlock (T925c)", () => {
	it("keeps matched domain tools deferred and never calls setActiveTools", () => {
		const entries: IndexedEntry[] = [
			classifyEntry(
				raw({
					name: "deseq2-workflow",
					kind: "skill",
					description: "Bulk RNA-seq differential expression with DESeq2",
					declaredDomain: "single-cell-omics",
				}),
				{},
			),
			classifyEntry(
				raw({
					name: "omics-tools",
					kind: "tool",
					description: "Single-cell and RNA-seq analysis tools",
					declaredDomain: "single-cell-omics",
					tools: ["analysis_run", "omics_fetch"],
				}),
				{},
			),
			classifyEntry(
				raw({
					name: "pubmed-tools",
					kind: "tool",
					description: "PubMed literature search",
					declaredDomain: "literature-web",
					tools: ["pubmed_search"],
				}),
				{},
			),
		];
		const setActiveTools = vi.fn();
		const appendEntry = vi.fn();
		const pi = {
			getActiveTools: () => ["read"],
			getAllTools: () => [
				{ name: "read", exposure: "visible" },
				{ name: "analysis_run", exposure: "deferred" },
				{ name: "omics_fetch", exposure: "deferred" },
				{ name: "pubmed_search", exposure: "deferred" },
			],
			setActiveTools,
			appendEntry,
		} as unknown as ExtensionAPI;

		const record = expandDomains(pi, entries, [], "capability_load", { query: "deseq2" });
		expect(record.domains).toEqual(["single-cell-omics"]);
		expect("activated" in record).toBe(false);
		expect(setActiveTools).not.toHaveBeenCalled();

		setActiveTools.mockClear();
		const toolHit = expandDomains(pi, entries, [], "capability_load", { query: "pubmed" });
		expect(toolHit.domains).toEqual(["literature-web"]);
		expect("activated" in toolHit).toBe(false);
		expect(setActiveTools).not.toHaveBeenCalled();

		setActiveTools.mockClear();
		const miss = expandDomains(pi, entries, [], "capability_load", { query: "zzzz-unmatched-topic" });
		expect(miss.domains).toEqual([]);
		expect("activated" in miss).toBe(false);
		expect(setActiveTools).not.toHaveBeenCalled();
	});
});

describe("P1-9: local Laya recall timeout budget", () => {
	it("uses wider timeout for laya-local cold start while preserving hosted-jev timeout", async () => {
		const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
		const pi = {
			events: { on: () => () => undefined, emit: vi.fn() },
			appendEntry: vi.fn(),
		} as unknown as ExtensionAPI;
		const makeCtx = () =>
			({
				cwd: "/tmp/project",
				modelRegistry: {
					findOfType: () => ({ id: "drone-laya-zh-en-v1", provider: "laya-local" }),
					getApiKeyForProvider: async () => "local-token",
					classify: vi.fn(async () => ({
						stopReason: "stop",
						answers: {
							needVault: { type: "bool", probability: 0.1 },
							needSessionRecall: { type: "bool", probability: 0.1 },
							needTemporal: { type: "bool", probability: 0.1 },
						},
					})),
				},
			}) as unknown as ExtensionContext;
		try {
			const localSettings = { threshold: 0.6, jev: { provider: "laya-local", model: "drone-laya-zh-en-v1" } };
			await runPreTurnRecall(pi, makeCtx(), localSettings, "Check vault protocol", [], []);
			expect(timeoutSpy).toHaveBeenCalledWith(LOCAL_RECALL_COLD_START_TIMEOUT_MS);
			expect(LOCAL_RECALL_COLD_START_TIMEOUT_MS).toBeGreaterThan(LOCAL_RECALL_TIMEOUT_MS);
			expect(LOCAL_RECALL_COLD_START_TIMEOUT_MS).toBeLessThanOrEqual(LOCAL_RECALL_COLD_START_BUDGET_MS);

			timeoutSpy.mockClear();
			await runPreTurnRecall(
				pi,
				makeCtx(),
				localSettings,
				"Check vault protocol",
				[],
				[{ type: "message", message: { role: "assistant", content: "prev" } }],
			);
			expect(timeoutSpy).toHaveBeenCalledWith(LOCAL_RECALL_TIMEOUT_MS);
			expect(LOCAL_RECALL_TIMEOUT_MS).toBeLessThanOrEqual(PRE_TURN_RECALL_BUDGET_MS);
			expect(LOCAL_RECALL_TIMEOUT_MS).toBeLessThan(RECALL_TIMEOUT_MS);

			timeoutSpy.mockClear();
			await runPreTurnRecall(
				pi,
				makeCtx(),
				{ threshold: 0.6, jev: { provider: "typesafe", model: "jev-latest" } },
				"Check vault protocol",
				[],
				[],
			);
			const hostedTimeout = timeoutSpy.mock.calls[0]?.[0] ?? 0;
			expect(hostedTimeout).toBeGreaterThan(0);
			expect(hostedTimeout).toBeLessThanOrEqual(PRE_TURN_RECALL_BUDGET_MS);
		} finally {
			timeoutSpy.mockRestore();
		}
	});
});
