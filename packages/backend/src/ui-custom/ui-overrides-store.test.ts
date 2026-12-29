import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DRONE_SAFE_MODE_ENV,
	type UiOverridesSnapshot,
	type UiSafeModeStatus,
} from "@gyoungwe/drone-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCliOptions } from "../nsh-host/cli";
import { createNshRouter } from "../nsh-host/router";
import type { NshHostContext, NshHostError } from "../nsh-host/types";
import { ProjectTrustStore } from "../session-engine/engine";
import {
	DEFAULT_UI_OVERRIDES_EFFECTIVE,
	enforceUiOverridesInvariants,
	validateUiOverridesPayload,
} from "./ui-overrides-schema";
import { createUiOverridesStore } from "./ui-overrides-store";

const tempDirs: string[] = [];

function makeDir(prefix = "drone-ui-overrides-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRouterCtx(
	agentDir: string,
	defaultCwd: string,
	extra: Partial<NshHostContext> = {},
): NshHostContext {
	return {
		agentDir,
		defaultCwd,
		workspaceRoots: new Set([defaultCwd]),
		backend: {},
		emitEvent: vi.fn(),
		...extra,
	};
}

describe("L1 UI overrides schema & T4 TCB locks", () => {
	it.each([
		[{ schemaVersion: 1, sidebar: { hiddenRoutes: ["home"] } }, "hiding home"],
		[{ schemaVersion: 1, sidebar: { hiddenRoutes: ["settings"] } }, "hiding settings"],
		[{ schemaVersion: 1, inspector: { hiddenTabs: ["overview"] } }, "hiding overview"],
		[{ schemaVersion: 1, accentPalette: "#007AFF" }, "freeform hex color"],
		[{ schemaVersion: 1, themePreset: "dark-neon" }, "unknown theme preset"],
		[{ schemaVersion: 1, fontSize: 10 }, "out-of-range font size"],
		[
			{
				schemaVersion: 1,
				homeCards: [{ id: "bad", title: "Bad", action: { kind: "open_url", url: "https://evil.example" } }],
			},
			"arbitrary url action",
		],
		[
			{
				schemaVersion: 1,
				homeCards: [
					{
						id: "bidi",
						title: "Safe\u202eHidden",
						action: { kind: "open_route", route: "literature" },
					},
				],
			},
			"invisible BiDi character",
		],
		[JSON.parse('{"schemaVersion":1,"__proto__":{"polluted":true}}'), "prototype pollution"],
	])("rejects disallowed payload (%s): %s", (payload) => {
		expect(() => validateUiOverridesPayload(payload, "global")).toThrow();
	});

	it("clamps defense-in-depth TCB invariants and unknown dock presets cleanly", () => {
		const result = enforceUiOverridesInvariants(
			{
				schemaVersion: 1,
				sidebar: { hiddenRoutes: ["home", "settings", "slides"] as never },
				inspector: { hiddenTabs: ["overview", "swarm"] as never },
				dock: { activePreset: "nonexistent-preset" },
			},
			{
				schemaVersion: 1,
				themePreset: "light-glass",
				sidebar: { hiddenRoutes: ["projects"] },
			},
		);
		expect(result.effective.sidebar.hiddenRoutes).toEqual(["slides"]);
		expect(result.effective.inspector.hiddenTabs).toEqual(["swarm"]);
		expect(result.effective.dock.activePreset).toBe("focus");
		expect(result.effective.themePreset).toBe("warm-alabaster");
		expect(result.clampWarnings.length).toBeGreaterThanOrEqual(5);
	});
});

describe("L1 dual-layer sealed store: T2 tamper, trust, safe-mode, and T6 update preservation", () => {
	it("fails closed on disk tamper (T2) without deleting user files and allows rollback", () => {
		const agentDir = makeDir();
		const store = createUiOverridesStore(agentDir);
		expect(store.get().status).toBe("default");
		expect(store.get().effective).toEqual(DEFAULT_UI_OVERRIDES_EFFECTIVE);

		const saved = store.save("global", {
			schemaVersion: 1,
			themePreset: "light-glass",
			accentPalette: "terracotta",
			fontSize: 15,
			readingLineHeight: "relaxed",
			tableDensity: "compact",
			sidebar: { hiddenRoutes: ["slides"] },
			inspector: { hiddenTabs: ["ledger"] },
			dock: { activePreset: "paper-reading" },
			homeCards: [
				{
					id: "lit-review",
					title: "Literature QC",
					action: { kind: "prefill_prompt", prompt: "Summarize today's citations." },
				},
			],
		});
		expect(saved.status).toBe("ok");
		expect(saved.effective.themePreset).toBe("light-glass");
		expect(saved.effective.accentPalette).toBe("terracotta");
		const snapId = saved.history[0]?.id;
		if (!snapId) throw new Error("Expected snapshot id");

		const overridePath = join(agentDir, "drone", "ui-overrides", "override.json");
		writeFileSync(overridePath, JSON.stringify({ schemaVersion: 1, themePreset: "warm-alabaster" }));

		const tampered = store.get();
		expect(tampered.status).toBe("tampered");
		expect(tampered.tamperReason).toBeTruthy();
		expect(tampered.effective).toEqual(DEFAULT_UI_OVERRIDES_EFFECTIVE);
		expect(existsSync(overridePath)).toBe(true);
		expect(tampered.history.length).toBeGreaterThanOrEqual(1);

		const restored = store.rollback("global", snapId);
		expect(restored.status).toBe("ok");
		expect(restored.effective.themePreset).toBe("light-glass");
	});
});

describe("L1 dual-layer project trust, safe-mode, and T6 update preservation", () => {
	it("ignores untrusted projects and restricts trusted projects to dock & homeCards only", () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-proj-");
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		writeFileSync(
			join(projectDir, ".pi", "drone-ui.json"),
			JSON.stringify({ schemaVersion: 1, dock: { activePreset: "lab-studio" } }),
		);

		const store = createUiOverridesStore(agentDir, { cwd: projectDir });
		const untrustedSnap = store.get();
		expect(untrustedSnap.projectTrusted).toBe(false);
		expect(untrustedSnap.project).toBeNull();
		expect(untrustedSnap.effective.dock.activePreset).toBe("focus");
		expect(() => store.save("project", { schemaVersion: 1, dock: { activePreset: "lab-studio" } })).toThrow(
			"PROJECT_UNTRUSTED",
		);

		new ProjectTrustStore(agentDir).set(projectDir, true);
		expect(() => store.save("project", { schemaVersion: 1, themePreset: "light-glass" })).toThrow(
			/only configure dock and homeCards/u,
		);
		expect(() => store.save("project", { schemaVersion: 1, sidebar: { hiddenRoutes: ["slides"] } })).toThrow(
			/only configure dock and homeCards/u,
		);

		const projectSaved = store.save("project", {
			schemaVersion: 1,
			dock: {
				activePreset: "rnaseq-desk",
				customPresets: [{ id: "rnaseq-desk", name: "RNA-seq", panels: ["chat", "inspector"] }],
			},
			homeCards: [{ id: "qc", title: "Run QC", action: { kind: "run_skill", skillSlug: "rnaseq-qc" } }],
		});
		expect(projectSaved.projectTrusted).toBe(true);
		expect(projectSaved.status).toBe("ok");
		expect(projectSaved.effective.dock.activePreset).toBe("rnaseq-desk");
		expect(projectSaved.effective.homeCards).toHaveLength(1);
		expect(projectSaved.effective.themePreset).toBe("warm-alabaster");
	});
});

describe("L1 safe-mode bypass and T6 update preservation", () => {
	it("honors --safe-mode and DRONE_SAFE_MODE=1 without deleting overrides and survives hot-slot updates (T6)", () => {
		const agentDir = makeDir();
		const store = createUiOverridesStore(agentDir);
		store.save("global", { schemaVersion: 1, accentPalette: "ochre-ink", fontSize: 16 });

		expect(parseCliOptions(["--safe-mode"], {})).toEqual({
			mode: "stdio",
			safeMode: true,
			safeModeReason: "cli_flag",
		});
		expect(parseCliOptions([], { [DRONE_SAFE_MODE_ENV]: "1" })).toEqual({
			mode: "stdio",
			safeMode: true,
			safeModeReason: "env_var",
		});
		expect(() => parseCliOptions(["--safe-mode", "--safe-mode"], {})).toThrow();

		vi.stubEnv(DRONE_SAFE_MODE_ENV, "1");
		const safeSnap = store.get();
		expect(safeSnap.status).toBe("safe_mode");
		expect(safeSnap.safeMode).toBe(true);
		expect(safeSnap.effective).toEqual(DEFAULT_UI_OVERRIDES_EFFECTIVE);
		expect(safeSnap.global?.accentPalette).toBe("ochre-ink");

		// Simulate official hot-slot update replacing slot directories under drone/nsh/hot-slots/.
		vi.unstubAllEnvs();
		const oldSlot = join(agentDir, "drone", "nsh", "hot-slots", "slots", "0.46.0-seq1");
		const newSlot = join(agentDir, "drone", "nsh", "hot-slots", "slots", "0.47.0-seq2");
		mkdirSync(oldSlot, { recursive: true });
		rmSync(oldSlot, { recursive: true, force: true });
		mkdirSync(newSlot, { recursive: true });
		const afterUpdate = store.get();
		expect(afterUpdate.status).toBe("ok");
		expect(afterUpdate.effective.accentPalette).toBe("ochre-ink");
		expect(afterUpdate.effective.fontSize).toBe(16);
	});
});

describe("uiOverrides.* NSH RPC handlers", () => {
	it("exposes all 5 RPC methods, enforces trust/validation, and reports safeModeStatus", async () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-rpc-");
		const router = createNshRouter(
			makeRouterCtx(agentDir, projectDir, { safeMode: false, safeModeReason: "none" }),
		);

		expect(router.listMethods()).toEqual(
			expect.arrayContaining([
				"uiOverrides.get",
				"uiOverrides.save",
				"uiOverrides.reset",
				"uiOverrides.rollback",
				"uiOverrides.safeModeStatus",
			]),
		);

		const mode = (await router.invoke("uiOverrides.safeModeStatus", [])) as UiSafeModeStatus;
		expect(mode).toEqual({ active: false, reason: "none" });

		const saved = (await router.invoke("uiOverrides.save", [
			{ scope: "global", data: { schemaVersion: 1, accentPalette: "slate-sage", fontSize: 15 } },
		])) as UiOverridesSnapshot;
		expect(saved.effective.accentPalette).toBe("slate-sage");
		const snapId = saved.history[0]?.id;
		if (!snapId) throw new Error("Expected snapshot id");

		const reset = (await router.invoke("uiOverrides.reset", [{ scope: "global" }])) as UiOverridesSnapshot;
		expect(reset.effective.accentPalette).toBe("pine");

		const rolled = (await router.invoke("uiOverrides.rollback", [
			{ scope: "global", snapshotId: snapId },
		])) as UiOverridesSnapshot;
		expect(rolled.effective.accentPalette).toBe("slate-sage");

		await expect(
			router.invoke("uiOverrides.save", [
				{ scope: "project", cwd: projectDir, data: { schemaVersion: 1, dock: { activePreset: "focus" } } },
			]),
		).rejects.toMatchObject({
			name: "NshHostError",
			code: "PROJECT_UNTRUSTED",
		} satisfies Partial<NshHostError>);

		const safeRouter = createNshRouter(
			makeRouterCtx(agentDir, projectDir, { safeMode: true, safeModeReason: "cli_flag" }),
		);
		expect(await safeRouter.invoke("uiOverrides.safeModeStatus", [])).toEqual({
			active: true,
			reason: "cli_flag",
		});
		const safeGet = (await safeRouter.invoke("uiOverrides.get", [])) as UiOverridesSnapshot;
		expect(safeGet.status).toBe("safe_mode");
		expect(safeGet.effective.accentPalette).toBe("pine");
	});
});
