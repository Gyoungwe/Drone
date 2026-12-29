import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DRONE_SAFE_MODE_ENV, type UiOverridesSnapshot } from "@gyoungwe/drone-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { redactUiErrorPaths } from "../nsh-host/handlers/ui-overrides";
import { assertSecureNodeRuntime } from "../nsh-host/hardening";
import { createNshRouter } from "../nsh-host/router";
import type { NshHostContext, NshHostError } from "../nsh-host/types";
import { ProjectTrustStore } from "../session-engine/engine";
import {
	DEFAULT_UI_OVERRIDES_EFFECTIVE,
	enforceUiOverridesInvariants,
	validateUiOverridesPayload,
} from "./ui-overrides-schema";
import { createUiOverridesStore } from "./ui-overrides-store";

function trySymlinkFile(target: string, linkPath: string): boolean {
	try {
		symlinkSync(target, linkPath, "file");
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) return false;
		throw error;
	}
}

const tempDirs: string[] = [];

function makeDir(prefix = "drone-ui-sec-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeCtx(agentDir: string, defaultCwd: string, extra: Partial<NshHostContext> = {}): NshHostContext {
	return {
		agentDir,
		defaultCwd,
		workspaceRoots: new Set([defaultCwd]),
		backend: {},
		emitEvent: vi.fn(),
		...extra,
	};
}

const MALICIOUS_PAYLOADS: ReadonlyArray<readonly [unknown, string]> = [
	[{ schemaVersion: 1, sidebar: { hiddenRoutes: ["HOME"] } }, "uppercase home"],
	[{ schemaVersion: 1, sidebar: { hiddenRoutes: [" home "] } }, "whitespace home"],
	[{ schemaVersion: 1, sidebar: { hiddenRoutes: ["home", "home"] } }, "duplicate home"],
	[{ schemaVersion: 1, sidebar: { hiddenRoutes: ["SETTINGS"] } }, "uppercase settings"],
	[{ schemaVersion: 1, sidebar: { hiddenRoutes: ["slides", 123] } }, "non-string route"],
	[{ schemaVersion: 1, inspector: { hiddenTabs: ["OVERVIEW"] } }, "uppercase overview"],
	[{ schemaVersion: 1, inspector: { hiddenTabs: [" overview "] } }, "whitespace overview"],
	[{ schemaVersion: 1, accentPalette: "rgb(0, 122, 255)" }, "css rgb accent"],
	[
		{
			schemaVersion: 1,
			homeCards: [
				{ id: "xss1", title: "<script>alert(1)</script>", action: { kind: "open_route", route: "home" } },
			],
		},
		"script tag in title",
	],
	[
		{
			schemaVersion: 1,
			homeCards: [
				{
					id: "xss2",
					title: "Safe",
					subtitle: "<img src=x onerror=alert(1)>",
					action: { kind: "open_route", route: "home" },
				},
			],
		},
		"img onerror in subtitle",
	],
	[
		{
			schemaVersion: 1,
			homeCards: [
				{ id: "xss3", title: "javascript:alert(1)", action: { kind: "open_route", route: "home" } },
			],
		},
		"javascript URI in title",
	],
	[
		{
			schemaVersion: 1,
			dock: {
				customPresets: [
					{ id: "css1", name: "Lab", description: "@import url(https://evil.example)", panels: ["chat"] },
				],
			},
		},
		"CSS @import in description",
	],
	[
		{
			schemaVersion: 1,
			homeCards: [{ id: "blank", title: "   ", action: { kind: "open_route", route: "home" } }],
		},
		"blank title",
	],
	[
		{
			schemaVersion: 1,
			homeCards: [
				{ id: "trav", title: "Skill", action: { kind: "run_skill", skillSlug: "foo/../../etc/passwd" } },
			],
		},
		"path traversal skillSlug",
	],
	[
		{
			schemaVersion: 1,
			homeCards: [
				{ id: "url", title: "Skill", action: { kind: "run_skill", skillSlug: "https://evil.example/x" } },
			],
		},
		"URL scheme in skillSlug",
	],
	[
		{
			schemaVersion: 1,
			homeCards: [{ id: "v", title: "View", action: { kind: "open_custom_view", viewId: "a..b" } }],
		},
		"dot-dot in viewId",
	],
	[
		{
			schemaVersion: 1,
			dock: { customPresets: [{ id: "p1", name: "P", panels: ["custom-view:.."] }] },
		},
		"dot-dot in dock panels",
	],
	[JSON.parse('{"schemaVersion":1,"dock":{"__proto__":{"polluted":true}}}'), "nested __proto__"],
	[JSON.parse('{"schemaVersion":1,"constructor":{"prototype":{"polluted":true}}}'), "constructor key"],
];

describe("L1 UI overrides adversarial validation (T2/T4-L1)", () => {
	it.each(MALICIOUS_PAYLOADS)("rejects malicious payload (%j): %s", (payload) => {
		expect(() => validateUiOverridesPayload(payload, "global")).toThrow();
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	it("allows benign scientific titles and isolates returned defaults from mutation", () => {
		const valid = validateUiOverridesPayload(
			{
				schemaVersion: 1,
				homeCards: [
					{
						id: "deg",
						title: "RNA-seq (padj < 0.05)",
						action: { kind: "run_skill", skillSlug: "bio:rnaseq-qc" },
					},
				],
			},
			"global",
		);
		expect(valid.homeCards?.[0]?.title).toBe("RNA-seq (padj < 0.05)");

		const inv = enforceUiOverridesInvariants(
			{
				schemaVersion: 1,
				sidebar: { hiddenRoutes: ["HOME", " home ", "slides", "slides"] as never },
				inspector: { hiddenTabs: ["OVERVIEW", "swarm", "swarm"] as never },
			},
			null,
		);
		expect(inv.effective.sidebar.hiddenRoutes).toEqual(["slides"]);
		expect(inv.effective.inspector.hiddenTabs).toEqual(["swarm"]);

		const snap = createUiOverridesStore(makeDir(), { safeMode: true }).get();
		(snap.effective.sidebar.hiddenRoutes as string[]).push("slides");
		expect(DEFAULT_UI_OVERRIDES_EFFECTIVE.sidebar.hiddenRoutes).toEqual([]);
	});
});

describe("uiOverrides.* RPC boundary and path redaction", () => {
	it("rejects extra params, prototype pollution, bad snapshotIds, and keeps get side-effect free", async () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-rpc-sec-");
		const router = createNshRouter(
			makeCtx(agentDir, projectDir, { safeMode: false, safeModeReason: "none" }),
		);

		const initial = (await router.invoke("uiOverrides.get", [])) as UiOverridesSnapshot;
		expect(initial.status).toBe("default");
		expect(existsSync(join(agentDir, "drone", "ui-overrides"))).toBe(false);

		await expect(router.invoke("uiOverrides.get", [{ extra: 1 }])).rejects.toMatchObject({
			code: "INVALID_PARAMS",
		} satisfies Partial<NshHostError>);
		await expect(router.invoke("uiOverrides.safeModeStatus", [{ extra: 1 }])).rejects.toMatchObject({
			code: "INVALID_PARAMS",
		});
		await expect(
			router.invoke("uiOverrides.save", [
				JSON.parse('{"scope":"global","data":{"schemaVersion":1},"__proto__":{"x":1}}'),
			]),
		).rejects.toMatchObject({ code: "INVALID_PARAMS" });
		await expect(
			router.invoke("uiOverrides.rollback", [{ scope: "global", snapshotId: "../../etc/passwd" }]),
		).rejects.toMatchObject({ code: "INVALID_PARAMS" });
	});

	it("never leaks absolute filesystem paths in tamperReason or RPC errors", async () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-rpc-leak-");
		const router = createNshRouter(
			makeCtx(agentDir, projectDir, { safeMode: false, safeModeReason: "none" }),
		);

		const secretMissingPath = join(projectDir, "super-secret-nonexistent-subdir");
		try {
			await router.invoke("uiOverrides.get", [{ cwd: secretMissingPath }]);
			expect.unreachable("Expected nonexistent cwd to throw");
		} catch (error) {
			expect((error as Error).message).not.toContain(secretMissingPath);
			expect((error as Error).message).not.toContain(tmpdir());
		}

		expect(redactUiErrorPaths("ENOENT: C:/Users/alice/secret/drone-ui.json")).toBe("ENOENT: <path>");
		expect(redactUiErrorPaths("ENOENT: C:\\Users\\alice\\secret\\drone-ui.json")).toBe("ENOENT: <path>");

		const overrideDir = join(agentDir, "drone", "ui-overrides");
		mkdirSync(overrideDir, { recursive: true });
		const outside = join(makeDir(), "outside.json");
		writeFileSync(outside, '{"schemaVersion":1}');
		if (trySymlinkFile(outside, join(overrideDir, "override.json"))) {
			const tampered = (await router.invoke("uiOverrides.get", [])) as UiOverridesSnapshot;
			expect(tampered.status).toBe("tampered");
			expect(tampered.tamperReason).toBe("global: Symlink rejected");
			expect(tampered.tamperReason).not.toContain(agentDir);

			try {
				await router.invoke("uiOverrides.save", [{ scope: "global", data: { schemaVersion: 1 } }]);
				expect.unreachable("Expected symlink write to fail");
			} catch (error) {
				expect((error as Error).message).not.toContain(agentDir);
			}
		}
	});
});

describe("uiOverrides safe-mode recovery and hardened env preservation", () => {
	it("supports rollback recovery during safe mode and preserves DRONE_SAFE_MODE=1 in hardened env", async () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-safe-recover-");
		new ProjectTrustStore(agentDir).set(projectDir, true);

		const normalRouter = createNshRouter(
			makeCtx(agentDir, projectDir, { safeMode: false, safeModeReason: "none" }),
		);
		const first = (await normalRouter.invoke("uiOverrides.save", [
			{ scope: "global", data: { schemaVersion: 1, accentPalette: "terracotta" } },
		])) as UiOverridesSnapshot;
		const snap1 = first.history[0]?.id;
		if (!snap1) throw new Error("Expected snapshot id");
		await normalRouter.invoke("uiOverrides.save", [
			{ scope: "global", data: { schemaVersion: 1, accentPalette: "ochre-ink" } },
		]);

		const safeRouter = createNshRouter(
			makeCtx(agentDir, projectDir, { safeMode: true, safeModeReason: "cli_flag" }),
		);
		const rolledInSafe = (await safeRouter.invoke("uiOverrides.rollback", [
			{ scope: "global", snapshotId: snap1 },
		])) as UiOverridesSnapshot;
		expect(rolledInSafe.status).toBe("safe_mode");
		expect(rolledInSafe.effective.accentPalette).toBe("pine");
		expect(rolledInSafe.global?.accentPalette).toBe("terracotta");

		const afterExitSafe = (await normalRouter.invoke("uiOverrides.get", [])) as UiOverridesSnapshot;
		expect(afterExitSafe.status).toBe("ok");
		expect(afterExitSafe.effective.accentPalette).toBe("terracotta");

		const entry = fileURLToPath(new URL("../nsh-host/cli.ts", import.meta.url));
		const preload = new URL("../../../../node_modules/jiti/lib/jiti-register.mjs", import.meta.url).href;
		const envKeep: NodeJS.ProcessEnv = { HOME: "/home", [DRONE_SAFE_MODE_ENV]: "1" };
		assertSecureNodeRuntime({ env: envKeep, entry, execArgv: ["--disable-sigusr1", "--import", preload] });
		expect(envKeep[DRONE_SAFE_MODE_ENV]).toBe("1");

		const envStrip: NodeJS.ProcessEnv = { HOME: "/home", [DRONE_SAFE_MODE_ENV]: "0" };
		assertSecureNodeRuntime({ env: envStrip, entry, execArgv: ["--disable-sigusr1", "--import", preload] });
		expect(envStrip[DRONE_SAFE_MODE_ENV]).toBeUndefined();
	});
});
