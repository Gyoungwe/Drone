import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { autoUnlockRoute } from "./auto-unlock.ts";
import type { IndexedEntry } from "./classify.ts";
import { EXPANDED_ENTRY } from "./expand.ts";
import { registerRouter } from "./extension.ts";
import { ruleHint, ruleRoute } from "./hint.ts";
import { FIGURE_RECIPE_DOMAINS, FIGURE_RECIPE_SKILL } from "./lexical.ts";

const tempDirs: string[] = [];
function makeTmpDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-router-recipe-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SAMPLE_ENTRIES: IndexedEntry[] = [
	{
		key: `skill:${FIGURE_RECIPE_SKILL}`,
		kind: "skill",
		name: FIGURE_RECIPE_SKILL,
		domain: "figures-presentation",
		domainSource: "declared",
		description: "Extract plotting aesthetic recipes from reference figures",
		brief: "Aesthetic recipe extraction",
		origin: "bundled",
		scope: "user",
		tools: [],
		fingerprint: "fp-recipe",
		path: "/skills/figure-aesthetic-recipe/SKILL.md",
	},
	{
		key: "skill:knowledge-base-notes",
		kind: "skill",
		name: "knowledge-base-notes",
		domain: "knowledge-base",
		domainSource: "declared",
		description: "Save notes to vault",
		brief: "Vault notes",
		origin: "bundled",
		scope: "user",
		tools: [],
		fingerprint: "fp-kb",
		path: "/skills/knowledge-base-notes/SKILL.md",
	},
];

describe("aesthetic recipe lexical router wiring", () => {
	it("routes figure aesthetic recipe prompt to figures-presentation + knowledge-base with explicit skill", () => {
		const hint = ruleHint("从这张参考图提炼审美配方");
		expect(hint).toBeDefined();
		expect(hint?.strength).toBe("strong");
		expect(hint?.domains).toEqual([...FIGURE_RECIPE_DOMAINS]);
		expect(hint?.explicitSkills).toEqual([FIGURE_RECIPE_SKILL]);

		const appended: Array<{ type: string; data: unknown }> = [];
		const fakePi = {
			appendEntry: (type: string, data: unknown) => {
				appended.push({ type, data });
			},
		} as unknown as ExtensionAPI;
		const fakeCtx = { ui: { setStatus: () => undefined } } as unknown as ExtensionContext;

		const routed: {
			domains: string[];
			expanded: boolean;
			newlyUnlockedSkills?: string[];
			details: Record<string, unknown>;
		} = {
			domains: [...(hint?.domains ?? [])],
			expanded: false,
			details: {
				v: 1,
				source: "rule",
				confidence: hint?.confidence,
				explicitSkills: hint ? ruleRoute(hint).explicitSkills : undefined,
			},
		};
		autoUnlockRoute(fakePi, fakeCtx, SAMPLE_ENTRIES, [], routed, "从这张参考图提炼审美配方");
		expect(routed.expanded).toBe(true);
		expect(routed.newlyUnlockedSkills).toContain(FIGURE_RECIPE_SKILL);
		expect(appended.some((entry) => entry.type === EXPANDED_ENTRY)).toBe(true);
	});

	it("does NOT trigger figure recipe on meta-questions or file lookups gated by Intent Gate", () => {
		const metaEn = ruleHint("how does the router work?");
		expect(metaEn?.domains ?? []).toEqual([]);

		// Contains "参考图" (a figure-recipe cue) but is a file_lookup caught by Intent Gate first.
		const fileLookup = ruleHint("参考图文件在哪里");
		expect(fileLookup?.strength).toBe("meta");
		expect(fileLookup?.domains).toEqual([]);

		const metaAudit = ruleHint("检查一下刚才的路由准不准");
		expect(metaAudit?.strength).toBe("meta");
		expect(metaAudit?.domains).toEqual([]);

		// Negated figure-recipe clause must not hijack another domain.
		const negated = ruleHint("不要提炼审美配方，帮我做单细胞聚类分析");
		expect(negated?.domains).toEqual(["single-cell-omics"]);
		expect(negated?.explicitSkills).toBeUndefined();
	});
});

describe("aesthetic recipe multi-turn auto-unlock", () => {
	it("unlocks figure-aesthetic-recipe on a later turn even if its domains were already expanded", () => {
		const appended: Array<{ type: string; data: unknown }> = [];
		const fakePi = {
			appendEntry: (type: string, data: unknown) => {
				appended.push({ type, data });
			},
		} as unknown as ExtensionAPI;
		const fakeCtx = { ui: { setStatus: () => undefined } } as unknown as ExtensionContext;
		const priorBranch = [
			{
				type: "custom",
				customType: EXPANDED_ENTRY,
				data: {
					v: 1,
					action: "load",
					domains: ["figures-presentation", "knowledge-base"],
					skills: ["knowledge-base-notes"],
					via: "auto",
				},
			},
		];
		const routed: {
			domains: string[];
			expanded: boolean;
			newlyUnlockedSkills?: string[];
			details: Record<string, unknown>;
		} = {
			domains: [...FIGURE_RECIPE_DOMAINS],
			expanded: false,
			details: { v: 1, source: "rule", confidence: 0.9, explicitSkills: [FIGURE_RECIPE_SKILL] },
		};
		autoUnlockRoute(fakePi, fakeCtx, SAMPLE_ENTRIES, priorBranch, routed, "从这张参考图提炼审美配方");
		expect(routed.expanded).toBe(true);
		expect(routed.newlyUnlockedSkills).toContain(FIGURE_RECIPE_SKILL);
		expect(appended.some((entry) => entry.type === EXPANDED_ENTRY)).toBe(true);
	});
});

async function createRouterFixture() {
	const root = makeTmpDir();
	const skillDir = join(root, "skills", "figure-aesthetic-recipe");
	const skillPath = join(skillDir, "SKILL.md");
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(
		skillPath,
		"---\nname: figure-aesthetic-recipe\ndomain: figures-presentation\ndescription: Extract plotting aesthetic recipes\n---\n# Recipe\n",
	);
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const pi = {
		on: (event: string, fn: (...args: unknown[]) => unknown) => {
			handlers.set(event, fn);
		},
		events: { emit: () => undefined, on: () => () => undefined },
		registerTool: () => undefined,
		registerCommand: () => undefined,
		appendEntry: () => undefined,
		getAllTools: () => [],
		getActiveTools: () => [],
	} as unknown as ExtensionAPI;
	registerRouter(pi, { agentDir: join(root, "agent"), homeDir: root });
	const ctx = {
		cwd: root,
		ui: { notify: () => undefined, setStatus: () => undefined },
		modelRegistry: {
			getAvailable: () => [],
			getApiKey: async () => undefined,
			getApiKeyForProvider: async () => undefined,
			findOfType: () => undefined,
		},
		sessionManager: { getSessionId: () => "sess-1", getBranch: () => [] },
	} as unknown as ExtensionContext;
	await handlers.get("session_start")?.({}, ctx);
	const recipeSkill = {
		name: FIGURE_RECIPE_SKILL,
		description: "Extract plotting aesthetic recipes from reference figures",
		filePath: skillPath,
		baseDir: skillDir,
		source: "bundled",
		sourceInfo: { scope: "user", source: "bundled", origin: "package" },
		disableModelInvocation: false,
	};
	return { onBefore: handlers.get("before_agent_start"), ctx, recipeSkill };
}

describe("aesthetic recipe lexical router runtime", () => {
	it("unlocks figure-aesthetic-recipe end-to-end via registerRouter before_agent_start", async () => {
		const { onBefore, ctx, recipeSkill } = await createRouterFixture();
		const res = (await onBefore?.(
			{
				messageType: "user",
				prompt: "从这张参考图提炼审美配方",
				systemPromptOptions: { skills: [recipeSkill] },
			},
			ctx,
		)) as { message?: { details?: { domains?: string[]; autoUnlockedSkills?: string[] } } } | undefined;

		expect(res?.message?.details?.domains).toEqual(["figures-presentation", "knowledge-base"]);
		expect(res?.message?.details?.autoUnlockedSkills).toContain(FIGURE_RECIPE_SKILL);

		const metaRes = (await onBefore?.(
			{
				messageType: "user",
				prompt: "how does the router work?",
				systemPromptOptions: { skills: [] },
			},
			ctx,
		)) as { message?: { details?: { domains?: string[] } } } | undefined;
		expect(metaRes?.message?.details?.domains ?? []).toEqual([]);
	});
});
