import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
		// Platform paths: on Windows `resolve` yields `C:\\home\\u`, and display paths use `~\\`.
		const home = resolve("/home/u");
		const at = (...parts: string[]) => join(home, ...parts);
		const tilde = (...parts: string[]) => join("~", ...parts);
		const agentDir = at(".pi", "agent");
		const cwd = at("repo", "pkg");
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
							{ path: at(".pi", "agent", "AGENTS.md") },
							{ path: at("repo", "AGENTS.md") },
							{ path: at("repo", "pkg", "AGENTS.md") },
						],
						cwd,
						projectTrusted: true,
						appendSystemPromptSources: [at(".pi", "agent", "APPEND_SYSTEM.md")],
					}),
				} as never,
			},
			agentDir,
			defaultCwd: home,
			workspaceRoots: new Set(),
			emitEvent: () => undefined,
		};
		const row = (scope: string, ...parts: string[]) => ({
			path: at(...parts),
			displayPath: tilde(...parts),
			scope,
		});
		const loaded = await loadedResourcesHandler(ctx, home)("s1");
		expect(loaded).toEqual({
			sessionId: "s1",
			cwd,
			projectTrusted: true,
			contextFiles: [
				row("global", ".pi", "agent", "AGENTS.md"),
				row("ancestor", "repo", "AGENTS.md"),
				row("project", "repo", "pkg", "AGENTS.md"),
			],
			appendSystemPromptSources: [row("global", ".pi", "agent", "APPEND_SYSTEM.md")],
			extensionErrors: [{ path: "/x.ts", error: "boom" }],
		});
		await expect(loadedResourcesHandler(ctx, home)("missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});
