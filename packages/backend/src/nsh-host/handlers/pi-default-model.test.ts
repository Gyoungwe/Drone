import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelInfo, NshHostContext } from "../types";
import { sessionModel } from "./bot-models";
import { modelCatalog } from "./models";
import { loadedResourcesHandler } from "./session-loaded-resources";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const model = (id: string, imageInput = false) => ({ id, name: id, contextWindow: 1000, imageInput });

function fixture(piSettings: Record<string, unknown>, prefs = { hiddenProviders: [], hiddenModels: {} }) {
	const root = mkdtempSync(join(tmpdir(), "drone-pi-default-"));
	dirs.push(root);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify(piSettings));
	const settings = {
		listProviders: async () => [
			{
				id: "acme",
				name: "Acme",
				configured: true,
				models: [model("v1", true), model("v2", true), model("v3")],
			},
		],
	};
	const models = { getPrefs: async () => ({ ...prefs, shownModels: [], subagentModels: {} }) };
	const ctx: NshHostContext = {
		backend: { settings: settings as never, models: models as never },
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	};
	return ctx;
}

const shown = (rows: ModelInfo[]) => rows.filter((m) => m.enabled).map((m) => m.id);

describe("model defaults follow Pi settings.json (Item #544 P1m)", () => {
	it("shows Pi's default model of a provider that has no Drone prefs yet", async () => {
		const ctx = fixture({ defaultProvider: "acme", defaultModel: "v3" });
		expect(shown(await modelCatalog(ctx).listModels())).toEqual(["v3"]);
	});

	it("shows the recommended picks when Pi has no default for the provider", async () => {
		const ctx = fixture({});
		expect(shown(await modelCatalog(ctx).listModels())).toEqual(["v1", "v2"]);
	});

	it("keeps explicit Drone prefs", async () => {
		const ctx = fixture({ defaultProvider: "acme", defaultModel: "v3" }, {
			hiddenProviders: [],
			hiddenModels: { acme: ["v1", "v3"] },
		} as never);
		expect(shown(await modelCatalog(ctx).listModels())).toEqual(["v2"]);
	});

	it("falls back to Pi's default model when Drone has none, before enabled[0]", async () => {
		const ctx = fixture({ defaultProvider: "acme", defaultModel: "v2" });
		const all: ModelInfo[] = ["v1", "v2"].map((id) => ({
			provider: "acme",
			providerName: "Acme",
			id,
			label: id,
			contextWindow: 1000,
			supportsVision: false,
			enabled: true,
		}));
		expect(await sessionModel(ctx, "main", all)).toEqual({ provider: "acme", modelId: "v2" });
		const ignored = fixture({ defaultProvider: "acme", defaultModel: "missing" });
		expect(await sessionModel(ignored, "main", all)).toEqual({ provider: "acme", modelId: "v1" });
	});
});

describe("sessions.loadedResources (Item #544 C1)", () => {
	it("returns the live session's context and prompt files with scopes", async () => {
		const home = "/home/u";
		const ctx: NshHostContext = {
			backend: {
				sessions: {
					listActiveSessionRuntime: () => [{ sessionId: "s1", streaming: false, compacting: false }],
					getLoadedResources: async () => ({
						skills: [],
						skillDiagnostics: [],
						extensions: [],
						extensionErrors: [{ path: "/x.ts", error: "boom" }],
						contextFiles: [
							{ path: "/home/u/.pi/agent/AGENTS.md" },
							{ path: "/home/u/repo/AGENTS.md" },
							{ path: "/home/u/repo/pkg/AGENTS.md" },
						],
						cwd: "/home/u/repo/pkg",
						projectTrusted: true,
						appendSystemPromptSources: ["/home/u/.pi/agent/APPEND_SYSTEM.md"],
					}),
				} as never,
			},
			agentDir: "/home/u/.pi/agent",
			defaultCwd: "/home/u",
			workspaceRoots: new Set(),
			emitEvent: () => undefined,
		};
		const loaded = await loadedResourcesHandler(ctx, home)("s1");
		expect(loaded).toEqual({
			sessionId: "s1",
			cwd: "/home/u/repo/pkg",
			projectTrusted: true,
			contextFiles: [
				{ path: "/home/u/.pi/agent/AGENTS.md", displayPath: "~/.pi/agent/AGENTS.md", scope: "global" },
				{ path: "/home/u/repo/AGENTS.md", displayPath: "~/repo/AGENTS.md", scope: "ancestor" },
				{ path: "/home/u/repo/pkg/AGENTS.md", displayPath: "~/repo/pkg/AGENTS.md", scope: "project" },
			],
			appendSystemPromptSources: [
				{
					path: "/home/u/.pi/agent/APPEND_SYSTEM.md",
					displayPath: "~/.pi/agent/APPEND_SYSTEM.md",
					scope: "global",
				},
			],
			extensionErrors: [{ path: "/x.ts", error: "boom" }],
		});
		await expect(loadedResourcesHandler(ctx, home)("missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});
