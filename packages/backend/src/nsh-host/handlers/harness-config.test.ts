import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessConfigSnapshot } from "@gyoungwe/drone-contracts/nsh-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectTrustStore } from "../../session-engine/sdk";
import { createNshRouter } from "../router";
import type { NshHostContext, NshHostError } from "../types";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "nsh-harness-config-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function makeContext(agentDir: string, defaultCwd: string): NshHostContext {
	return {
		agentDir,
		defaultCwd,
		workspaceRoots: new Set([defaultCwd]),
		backend: {},
		emitEvent: vi.fn(),
	};
}

it("registers all 4 harnessConfig methods and enforces PROJECT_UNTRUSTED on untrusted project save", async () => {
	const agentDir = await makeTempDir();
	const projectDir = await makeTempDir();
	const router = createNshRouter(makeContext(agentDir, projectDir));

	expect(router.listMethods()).toEqual(
		expect.arrayContaining([
			"harnessConfig.get",
			"harnessConfig.save",
			"harnessConfig.reset",
			"harnessConfig.rollback",
		]),
	);

	const initial = (await router.invoke("harnessConfig.get", [
		{ projectCwd: projectDir },
	])) as HarnessConfigSnapshot;
	expect(initial.projectTrusted).toBe(false);
	expect(initial.sealStatus).toEqual({ global: "missing", project: "skipped" });

	await expect(
		router.invoke("harnessConfig.save", [
			{ scope: "project", projectCwd: projectDir, override: { deliveryStyle: { language: "en" } } },
		]),
	).rejects.toMatchObject({
		name: "NshHostError",
		code: "PROJECT_UNTRUSTED",
	} satisfies Partial<NshHostError>);
});

it("supports global/project save, clamping, tamper fail-closed, reset, and rollback", async () => {
	const agentDir = await makeTempDir();
	const projectDir = await makeTempDir();
	const router = createNshRouter(makeContext(agentDir, projectDir));

	const savedGlobal = (await router.invoke("harnessConfig.save", [
		{
			scope: "global",
			projectCwd: projectDir,
			override: {
				deliveryStyle: { language: "zh", verbosity: "concise" },
				evaporation: { snipThreshold: 5 },
			},
			summary: "Initial global config",
		},
	])) as HarnessConfigSnapshot;
	expect(savedGlobal.effective.deliveryStyle.language).toBe("zh");
	expect(savedGlobal.effective.evaporation.snipThreshold).toBe(10);
	expect(savedGlobal.provenance["evaporation.snipThreshold"]?.clamped).toBe(true);
	const firstHistoryId = savedGlobal.history[0]?.id;
	if (!firstHistoryId) throw new Error("Expected saved history id");

	new ProjectTrustStore(agentDir).set(projectDir, true);
	const savedProject = (await router.invoke("harnessConfig.save", [
		{
			scope: "project",
			projectCwd: projectDir,
			override: {
				deliveryStyle: { language: "en" },
				domainAliases: { "single-cell-omics": ["custom-rpc-alias"] },
			},
			summary: "Project override",
		},
	])) as HarnessConfigSnapshot;
	expect(savedProject.projectTrusted).toBe(true);
	expect(savedProject.effective.deliveryStyle.language).toBe("en");

	await writeFile(
		join(projectDir, ".pi", "drone-harness.json"),
		JSON.stringify({ deliveryStyle: { language: "zh" } }),
	);
	const tampered = (await router.invoke("harnessConfig.get", [
		{ projectCwd: projectDir },
	])) as HarnessConfigSnapshot;
	expect(tampered.sealStatus.project).toBe("tampered");
	expect(tampered.effective.deliveryStyle.language).toBe("zh");

	const resetSnap = (await router.invoke("harnessConfig.reset", [
		{ scope: "global", section: "deliveryStyle", projectCwd: projectDir },
	])) as HarnessConfigSnapshot;
	expect(resetSnap.effective.deliveryStyle.language).toBe("auto");

	const rolledBack = (await router.invoke("harnessConfig.rollback", [
		{ scope: "global", historyId: firstHistoryId, projectCwd: projectDir },
	])) as HarnessConfigSnapshot;
	expect(rolledBack.effective.deliveryStyle.language).toBe("zh");
});

it("rejects invalid parameters and disallowed security keys with INVALID_PARAMS", async () => {
	const agentDir = await makeTempDir();
	const router = createNshRouter(makeContext(agentDir, agentDir));

	await expect(
		router.invoke("harnessConfig.save", [
			{ scope: "global", override: { permissions: { mode: "fullAccess" } } },
		]),
	).rejects.toMatchObject({ name: "NshHostError", code: "INVALID_PARAMS" });

	await expect(router.invoke("harnessConfig.save", [{ scope: "bad", override: {} }])).rejects.toMatchObject({
		name: "NshHostError",
		code: "INVALID_PARAMS",
	});

	await expect(
		router.invoke("harnessConfig.rollback", [{ scope: "global", historyId: "" }]),
	).rejects.toMatchObject({ name: "NshHostError", code: "INVALID_PARAMS" });
});
