import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ModelRegistry, Skill } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { MODEL_SETTINGS_CHANNEL, type ModelSettingsRequest } from "../src/models/settings.ts";
import {
	LOCAL_RECALL_TIMEOUT_MS,
	PRE_TURN_RECALL_BUDGET_MS,
	PRE_TURN_RECALL_MIN_STEP_MS,
	RECALL_CANDIDATES_CHANNEL,
	type RecallCandidatesRequest,
	runPreTurnRecall,
} from "../src/router/recall-hooks.ts";
import { createRouterState, refreshIndex } from "../src/router/router.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function makeFakePi() {
	const listeners = new Map<string, ((payload: unknown) => void)[]>();
	return {
		getAllTools: () => [],
		events: {
			on: (channel: string, fn: (payload: unknown) => void) => {
				const arr = listeners.get(channel) ?? [];
				arr.push(fn);
				listeners.set(channel, arr);
				return () => undefined;
			},
			emit: (channel: string, payload: unknown) => {
				for (const fn of listeners.get(channel) ?? []) fn(payload);
			},
		},
		appendEntry: vi.fn(),
	} as unknown as ExtensionAPI;
}

it("enforces LOCAL_RECALL_TIMEOUT_MS = 2500 and skips rerank when remaining budget < 400ms", async () => {
	expect(LOCAL_RECALL_TIMEOUT_MS).toBe(2_500);
	expect(PRE_TURN_RECALL_BUDGET_MS).toBe(3_000);
	expect(PRE_TURN_RECALL_MIN_STEP_MS).toBe(400);

	const pi = makeFakePi();
	pi.events.on(RECALL_CANDIDATES_CHANNEL, (payload) => {
		const req = payload as RecallCandidatesRequest;
		req.setHasVault?.(true);
		if (req.needVault) {
			req.add([
				{ id: "v1", title: "Note 1", path: "notes/1.md", summary: "RNA-seq QC", source: "vault" },
				{ id: "v2", title: "Note 2", path: "notes/2.md", summary: "Cluster QC", source: "vault" },
			]);
		}
	});

	let clock = 10_000;
	const classify = vi.fn(
		async (_state: Readonly<Record<string, string>>, questions: Readonly<Record<string, unknown>>) => {
			if (questions.needVault) {
				clock += 2_700;
				return {
					needVault: { value: true, confidence: 0.92 },
					needSessionRecall: { value: false, confidence: 0.9 },
					needTemporal: { value: false, confidence: 0.9 },
				};
			}
			throw new Error("rerank should not run when remaining budget is below 400ms");
		},
	);

	const ctx = { cwd: "/tmp/proj", modelRegistry: {} } as unknown as ExtensionContext;
	const res = await runPreTurnRecall(
		pi,
		ctx,
		{ threshold: 0.6, jev: { provider: "laya-local", model: "drone-laya-zh-en-v1" } },
		"Check my RNA-seq notes",
		[],
		[],
		classify,
		{ budgetMs: 3_000, now: () => clock },
	);

	expect(classify).toHaveBeenCalledTimes(1);
	expect(res.contextBlock).toBeUndefined();
	expect(res.trace.injectedCandidates).toEqual([]);
});

it("returns immediately from refreshIndex(force=false) without awaiting slow uncached catalogClassify", async () => {
	const dir = mkdtempSync(join(tmpdir(), "harness-t902-"));
	tempDirs.push(dir);
	const skillFile = join(dir, "slow-skill", "SKILL.md");
	mkdirSync(join(dir, "slow-skill"), { recursive: true });
	writeFileSync(skillFile, "---\nname: slow-skill\ndescription: Custom workflow\n---\nbody\n");

	const pi = makeFakePi();
	pi.events.on(MODEL_SETTINGS_CHANNEL, (payload) => {
		(payload as ModelSettingsRequest).answer({
			jev: { model: "laya-local/drone-laya-zh-en-v1", apiKey: "token", catalogClassify: true },
			jevThreshold: 0.5,
		});
	});

	let releaseClassify!: () => void;
	const classifyBlocked = new Promise<void>((resolve) => {
		releaseClassify = resolve;
	});
	const classifySpy = vi.fn(async () => {
		await classifyBlocked;
		return {
			stopReason: "stop",
			answers: { domain: { type: "choice", choice: "genomics", probability: 0.95 } },
		};
	});
	const registry = {
		findOfType: () => ({ id: "drone-laya-zh-en-v1", provider: "laya-local" }),
		getApiKeyForProvider: async () => "token",
		classify: classifySpy,
	} as unknown as ModelRegistry;

	const state = createRouterState();
	state.config = {
		agentDir: dir,
		homeDir: dir,
		indexDir: join(dir, "index"),
		overrides: {},
		pollIntervalMs: 0,
		watcher: { watchFile: vi.fn(), unwatchFile: vi.fn() },
		models: {},
	};
	const skill: Skill = {
		name: "slow-skill",
		description: "Custom workflow",
		filePath: skillFile,
		baseDir: join(dir, "slow-skill"),
		sourceInfo: { path: skillFile, source: "user", scope: "user", origin: "top-level" },
		disableModelInvocation: false,
	};

	await refreshIndex(pi, state, [skill], registry, false, dir);
	expect(state.dirty).toBe(false);

	releaseClassify();
	await state.models?.domainJob;
	expect(classifySpy).toHaveBeenCalledTimes(1);
	expect(state.dirty).toBe(true);
});
