import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ModelRegistry, Skill } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MODEL_SETTINGS_CHANNEL, type ModelSettingsRequest } from "../src/models/settings.ts";
import type { IndexedEntry } from "../src/router/classify.ts";
import { registerRouter } from "../src/router/extension.ts";
import { createRouterState, refreshIndex } from "../src/router/router.ts";
import {
	directorySkillFile,
	directorySkillRoot,
	persistIndex,
	projectIndexDir,
} from "../src/router/store.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function fakeSkill(name: string, filePath: string, scope: "user" | "project" = "user"): Skill {
	return {
		name,
		description: `Skill ${name} for specialized work`,
		filePath,
		baseDir: join(filePath, ".."),
		sourceInfo: { path: filePath, source: scope, scope, origin: "top-level" },
		disableModelInvocation: false,
	};
}

function fakePi(): ExtensionAPI {
	const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
	return {
		events: {
			emit: vi.fn(),
			on: vi.fn(),
		},
		getAllTools: vi.fn(() => []),
		on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		}),
		registerTool: vi.fn(),
		registerCommand: vi.fn(),
		_handlers: handlers,
	} as unknown as ExtensionAPI & { _handlers: Map<string, Array<(...args: unknown[]) => unknown>> };
}

function makeIndexedEntry(name: string, path: string, scope: "user" | "project"): IndexedEntry {
	writeFileSync(path, name);
	return {
		key: `skill:${name}`,
		kind: "skill",
		name,
		description: `${scope} skill`,
		path,
		scope,
		origin: "top-level",
		tools: [],
		fingerprint: `fp-${name}`,
		domain: "engineering",
		domainSource: "declared",
		brief: name,
		pinned: false,
		diagnostics: [],
	};
}

describe("Harness router R0 regressions (C11/C12/C13)", () => {
	it("C11: does not latch indexedJev when laya-local classifier is not ready yet on cold start", async () => {
		const agentDir = makeTempDir("harness-c11-");
		const indexDir = join(agentDir, "index");
		const skillFile = join(agentDir, "mystery-skill", "SKILL.md");
		mkdirSync(join(agentDir, "mystery-skill"), { recursive: true });
		writeFileSync(skillFile, "---\nname: mystery-skill\ndescription: Custom bio workflow\n---\nbody\n");

		const pi = fakePi();
		(pi.events.emit as ReturnType<typeof vi.fn>).mockImplementation((channel: string, req: unknown) => {
			if (channel === MODEL_SETTINGS_CHANNEL) {
				(req as ModelSettingsRequest).answer({
					jev: { model: "laya-local/drone-laya-zh-en-v1", apiKey: "loopback-token", catalogClassify: true },
					jevThreshold: 0.5,
				});
			}
		});
		const state = createRouterState();
		const noopWatcher = { watchFile: vi.fn(), unwatchFile: vi.fn() };
		state.config = {
			agentDir,
			homeDir: agentDir,
			indexDir,
			overrides: {},
			pollIntervalMs: 0,
			watcher: noopWatcher,
			models: {},
		};

		// 第 1 轮：laya-local 尚未在 ModelRegistry 中注册，createJev 返回 undefined
		const unavailableRegistry = {
			findOfType: () => undefined,
			getApiKeyForProvider: async () => undefined,
		} as unknown as ModelRegistry;

		const skills = [fakeSkill("mystery-skill", skillFile)];
		await refreshIndex(pi, state, skills, unavailableRegistry, false, agentDir);
		expect(state.dirty).toBe(false);
		expect(state.indexedJev).toBeUndefined();

		// 第 2 轮：即使 dirty=false，由于 indexedJev 未锁存，refreshIndex 仍会重新尝试分类
		const spyFindOfType = vi.fn(() => undefined);
		const secondRegistry = {
			findOfType: spyFindOfType,
			getApiKeyForProvider: async () => undefined,
		} as unknown as ModelRegistry;
		await refreshIndex(pi, state, skills, secondRegistry, false, agentDir);
		expect(spyFindOfType).toHaveBeenCalledTimes(1);
	});
});

describe("Harness router R0 regressions (C12/C13)", () => {
	it("C12: isolates project index merges, removes stale projDir when project skills disappear, and persists on cwd change", async () => {
		const root = makeTempDir("harness-c12-");
		const indexDir = join(root, "index");
		const cwdA = join(root, "proj-a");
		const cwdB = join(root, "proj-b");
		mkdirSync(cwdA, { recursive: true });
		mkdirSync(cwdB, { recursive: true });

		const globalEntry = makeIndexedEntry("global-s", join(root, "global-s.md"), "user");
		const projectEntry = makeIndexedEntry("proj-s", join(cwdA, "proj-s.md"), "project");

		// 1. 写入包含项目技能的 cwdA 索引
		await persistIndex(indexDir, [globalEntry, projectEntry], { cwd: cwdA });
		const projDirA = projectIndexDir(indexDir, cwdA);
		expect(existsSync(directorySkillFile(projDirA))).toBe(true);
		expect(directorySkillRoot(indexDir, cwdA)).toBe(join(projDirA, "skill"));

		// 2. 项目技能全部移除后，残留 projDirA 必须被删除，directorySkillRoot 回退到全局 indexDir
		await persistIndex(indexDir, [globalEntry], { cwd: cwdA });
		expect(existsSync(projDirA)).toBe(false);
		expect(directorySkillRoot(indexDir, cwdA)).toBe(join(indexDir, "skill"));

		// 3. refreshIndex 在 cwd 切换且指纹相同时，仍需为新 cwdB 落盘项目目录
		const pi = fakePi();
		const state = createRouterState();
		state.config = {
			agentDir: root,
			homeDir: root,
			indexDir,
			overrides: {},
			pollIntervalMs: 0,
			watcher: { watchFile: vi.fn(), unwatchFile: vi.fn() },
			models: { jevThreshold: 0.7 },
		};
		const projSkill = fakeSkill("proj-s", projectEntry.path ?? "", "project");
		const emptyRegistry = {
			findOfType: () => undefined,
			getApiKeyForProvider: async () => undefined,
		} as unknown as ModelRegistry;
		await refreshIndex(pi, state, [projSkill], emptyRegistry, false, cwdA);
		expect(existsSync(directorySkillFile(projectIndexDir(indexDir, cwdA)))).toBe(true);
		// 切换到 cwdB（指纹完全相同）：必须落盘 cwdB 的项目目录
		await refreshIndex(pi, state, [projSkill], emptyRegistry, false, cwdB);
		expect(existsSync(directorySkillFile(projectIndexDir(indexDir, cwdB)))).toBe(true);
	});
});

describe("Harness router R0 regressions (C13)", () => {
	it("C13: stops old polling watcher and restarts on new cwd when session_start re-enters", async () => {
		const root = makeTempDir("harness-c13-");
		const cwdA = join(root, "a");
		const cwdB = join(root, "b");
		mkdirSync(cwdA, { recursive: true });
		mkdirSync(cwdB, { recursive: true });

		const watched: string[] = [];
		const unwatched: string[] = [];
		const pi = fakePi() as ExtensionAPI & {
			_handlers: Map<string, Array<(...args: unknown[]) => Promise<void>>>;
		};
		registerRouter(pi, {
			agentDir: root,
			homeDir: root,
			indexDir: join(root, "index"),
			pollIntervalMs: 60_000,
			watcher: {
				watchFile: (path) => {
					watched.push(path);
				},
				unwatchFile: (path) => {
					unwatched.push(path);
				},
			},
		});

		const onStart = pi._handlers.get("session_start")?.[0];
		expect(onStart).toBeDefined();
		await onStart?.({}, { cwd: cwdA });
		const countAfterFirst = watched.length;
		expect(watched.some((p) => p.startsWith(cwdA))).toBe(true);
		expect(unwatched).toEqual([]);

		// 同 cwd 重入不重启
		await onStart?.({}, { cwd: cwdA });
		expect(watched.length).toBe(countAfterFirst);
		expect(unwatched).toEqual([]);

		// 切到 cwdB：先停旧 watcher（unwatch cwdA 路径），再为 cwdB 建新 watcher
		await onStart?.({}, { cwd: cwdB });
		expect(unwatched.some((p) => p.startsWith(cwdA))).toBe(true);
		expect(watched.some((p) => p.startsWith(cwdB))).toBe(true);

		const shutdownHandlers = pi._handlers.get("session_shutdown") ?? [];
		expect(shutdownHandlers.length).toBeGreaterThan(0);
		for (const handler of shutdownHandlers) await handler();
		expect(unwatched.some((p) => p.startsWith(cwdB))).toBe(true);
	});
});
