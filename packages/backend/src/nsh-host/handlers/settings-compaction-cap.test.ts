import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readCompactionMaxTriggerTokens } from "../../settings/harness";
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
	it("defaults to null, persists valid caps, normalizes 0 to null, and rejects invalid inputs", async ({
		onTestFinished,
	}) => {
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

		for (const bad of [-1, 10_000, 31_999, 2_000_001, 240_000.5, Number.NaN, "240000", true]) {
			await expect(router.invoke("settings.patch", [{ compactionMaxTriggerTokens: bad }])).rejects.toThrow(
				/compactionMaxTriggerTokens/,
			);
		}
	});
});
