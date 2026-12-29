import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	readCompactionMaxTriggerTokens,
	readContextManagerMode,
	writeCompactionMaxTriggerTokens,
} from "../../settings/harness";
import { createNshRouter } from "../router";
import type { DroneSettingsSnapshot, NshHostContext } from "../types";

async function makeCtx(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "nsh-compaction-cap-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "work");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		emitEvent: () => undefined,
	};
	return { agentDir, router: createNshRouter(ctx) };
}

describe("settings.get / settings.patch compactionMaxTriggerTokens", () => {
	it("defaults to null, persists valid caps, and normalizes 0 / null to null", async ({ onTestFinished }) => {
		const { agentDir, router } = await makeCtx(onTestFinished);

		const initial = (await router.invoke("settings.get", [])) as DroneSettingsSnapshot;
		expect(initial.compactionMaxTriggerTokens).toBeNull();
		expect(readCompactionMaxTriggerTokens(agentDir)).toBeNull();

		const set300k = (await router.invoke("settings.patch", [
			{ compactionMaxTriggerTokens: 300_000 },
		])) as DroneSettingsSnapshot;
		expect(set300k.compactionMaxTriggerTokens).toBe(300_000);
		expect(readCompactionMaxTriggerTokens(agentDir)).toBe(300_000);

		const fetched = (await router.invoke("settings.get", [])) as DroneSettingsSnapshot;
		expect(fetched.compactionMaxTriggerTokens).toBe(300_000);

		const zeroReset = (await router.invoke("settings.patch", [
			{ compactionMaxTriggerTokens: 0 },
		])) as DroneSettingsSnapshot;
		expect(zeroReset.compactionMaxTriggerTokens).toBeNull();
		expect(readCompactionMaxTriggerTokens(agentDir)).toBeNull();

		const set400k = (await router.invoke("settings.patch", [
			{ compactionMaxTriggerTokens: 400_000 },
		])) as DroneSettingsSnapshot;
		expect(set400k.compactionMaxTriggerTokens).toBe(400_000);

		const nullReset = (await router.invoke("settings.patch", [
			{ compactionMaxTriggerTokens: null },
		])) as DroneSettingsSnapshot;
		expect(nullReset.compactionMaxTriggerTokens).toBeNull();
		expect(readCompactionMaxTriggerTokens(agentDir)).toBeNull();
	});

	it("rejects out-of-range, fractional, non-finite, and non-numeric inputs with INVALID_ARGS", async ({
		onTestFinished,
	}) => {
		const { router } = await makeCtx(onTestFinished);
		for (const bad of [
			-1,
			10_000,
			31_999,
			2_000_001,
			240_000.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.NEGATIVE_INFINITY,
			"240000",
			"0",
			"",
			true,
			false,
			{},
			[],
		]) {
			await expect(
				router.invoke("settings.patch", [{ compactionMaxTriggerTokens: bad }]),
			).rejects.toMatchObject({
				code: "INVALID_ARGS",
				message: expect.stringContaining("compactionMaxTriggerTokens"),
			});
		}
	});
});

describe("settings.patch compactionMaxTriggerTokens isolation & legacy preservation", () => {
	it("preserves cap across unrelated patches, avoids dual-write in nsh/settings.json, and keeps legacy evap mode", async ({
		onTestFinished,
	}) => {
		const { agentDir, router } = await makeCtx(onTestFinished);
		await writeFile(
			join(agentDir, "settings.json"),
			JSON.stringify({ contextEvaporation: { enabled: false, tiers: { snip: 50 } } }),
		);

		const setMin = (await router.invoke("settings.patch", [
			{ compactionMaxTriggerTokens: 32_000 },
		])) as DroneSettingsSnapshot;
		expect(setMin.compactionMaxTriggerTokens).toBe(32_000);
		expect(readContextManagerMode(agentDir)).toBe("off");

		const setMax = (await router.invoke("settings.patch", [
			{ compactionMaxTriggerTokens: 2_000_000 },
		])) as DroneSettingsSnapshot;
		expect(setMax.compactionMaxTriggerTokens).toBe(2_000_000);

		// Patching unrelated fields or explicit undefined must never clear persisted cap
		const langPatched = (await router.invoke("settings.patch", [
			{ language: "en" },
		])) as DroneSettingsSnapshot;
		expect(langPatched.language).toBe("en");
		expect(langPatched.compactionMaxTriggerTokens).toBe(2_000_000);
		expect(readCompactionMaxTriggerTokens(agentDir)).toBe(2_000_000);

		const undefPatched = (await router.invoke("settings.patch", [
			{ compactionMaxTriggerTokens: undefined },
		])) as DroneSettingsSnapshot;
		expect(undefPatched.compactionMaxTriggerTokens).toBe(2_000_000);
		expect(readCompactionMaxTriggerTokens(agentDir)).toBe(2_000_000);

		// nsh/settings.json must not hold a divergent duplicate copy; evaporation.json is the single source of truth
		const nshSettings = JSON.parse(
			await readFile(join(agentDir, "drone", "nsh", "settings.json"), "utf8"),
		) as Record<string, unknown>;
		expect("compactionMaxTriggerTokens" in nshSettings).toBe(false);

		writeCompactionMaxTriggerTokens(agentDir, 250_000);
		const afterExternalEdit = (await router.invoke("settings.get", [])) as DroneSettingsSnapshot;
		expect(afterExternalEdit.compactionMaxTriggerTokens).toBe(250_000);
	});
});
