import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createNshRouter } from "./router";
import type { FastBrainStatus } from "./types";

async function installFixture(agentDir: string) {
	const root = join(agentDir, "npm/node_modules/@gyoungwe/pi-fastbrain");
	await mkdir(root, { recursive: true });
	await writeFile(
		join(root, "package.json"),
		JSON.stringify({ name: "@gyoungwe/pi-fastbrain", exports: { "./config": "./config.cjs" } }),
	);
	await writeFile(
		join(root, "config.cjs"),
		`const state={mode:null,keySet:false};
exports.openConfig=()=>({
 read:async()=>state,
 setKey:async key=>Object.assign(state,{key,keySet:!!key}),
 setMode:async mode=>Object.assign(state,{mode})
});`,
	);
}

it("opens only enabled task assistance, masks keys and binds the NSH switch to mode", async ({
	onTestFinished,
}) => {
	const agentDir = await mkdtemp(join(tmpdir(), "nsh-fastbrain-"));
	onTestFinished(() => rm(agentDir, { recursive: true, force: true }));
	const { invoke } = createNshRouter({
		agentDir,
		backend: {},
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		extensionRoots: [],
		emitEvent: () => undefined,
	});
	const get = () => invoke("settings.getFastBrain", []);
	const patch = (fastBrainEnabled: boolean) => invoke("settings.patch", [{ fastBrainEnabled }]);
	await installFixture(agentDir);
	expect(await get()).toEqual({ installed: false, mode: null, keySet: false });
	await expect(patch(true)).rejects.toThrow();
	await writeFile(
		join(agentDir, "settings.json"),
		JSON.stringify({ packages: ["npm:@gyoungwe/pi-fastbrain"] }),
	);
	const secret = randomUUID();
	await expect(invoke("settings.patch", [{ fastBrainKey: secret }])).rejects.toThrow();
	await expect(invoke("settings.setFastBrainMode", ["bad"])).rejects.toThrow();
	await expect(invoke("settings.setFastBrainKey", [" "])).rejects.toThrow();
	expect(await invoke("settings.setFastBrainKey", [secret])).toMatchObject({
		installed: true,
		mode: null,
		keySet: true,
	});
	expect(await invoke("settings.setFastBrainMode", ["jev"])).toMatchObject({
		installed: true,
		mode: "jev",
		keySet: true,
	});
	expect(await invoke("settings.get", [])).toMatchObject({ fastBrainEnabled: true });
	await patch(false);
	expect(await get()).toMatchObject({ installed: true, mode: null, keySet: true });
	await patch(true);
	expect(await get()).toMatchObject({ installed: true, mode: "local", keySet: true });
	expect(await invoke("settings.setFastBrainKey", [null])).toMatchObject({
		installed: true,
		mode: "local",
		keySet: false,
	});
});

async function seedCorpusFixture(agentDir: string) {
	await installFixture(agentDir);
	await writeFile(
		join(agentDir, "settings.json"),
		JSON.stringify({ packages: ["npm:@gyoungwe/pi-fastbrain"] }),
	);
	const corpusDir = join(agentDir, "drone", "decision-corpus");
	await mkdir(corpusDir, { recursive: true });
	await writeFile(
		join(corpusDir, "turn-routing.jsonl"),
		[
			JSON.stringify({ question: "turn-routing.v1", teacher: "claude", outcome: "accepted", redacted: true }),
			JSON.stringify({ question: "turn-routing.v1", private: true, redacted: false }),
		].join("\n"),
	);
	await writeFile(
		join(corpusDir, "memory-write-gate.jsonl"),
		`${JSON.stringify({ question: "memory-write-gate.v1", outcome: "accepted", redacted: true })}\n`,
	);
	return corpusDir;
}

it("persists Laya 6 decision point toggles and manages scrubbed decision corpus stats/export/clear", async ({
	onTestFinished,
}) => {
	const agentDir = await mkdtemp(join(tmpdir(), "nsh-fastbrain-corpus-"));
	onTestFinished(() => rm(agentDir, { recursive: true, force: true }));
	const corpusDir = await seedCorpusFixture(agentDir);
	const { invoke } = createNshRouter({
		agentDir,
		backend: {},
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		extensionRoots: [],
		emitEvent: () => undefined,
	});

	const initial = (await invoke("settings.getFastBrain", [])) as FastBrainStatus;
	expect(initial.points?.map((p) => p.key)).toEqual([
		"catalogClassify",
		"turnRouting",
		"routineScreening",
		"recallGate",
		"recallRerank",
		"memoryWriteGate",
	]);
	expect(initial).toMatchObject({
		corpusCaptureEnabled: false,
		corpusDir,
		corpusStats: {
			total: 3,
			withTeacher: 1,
			withOutcome: 2,
			byQuestion: { "turn-routing.v1": 2, "memory-write-gate.v1": 1 },
		},
	});

	const updated = (await invoke("settings.setFastBrain", [
		{ points: { turnRouting: false, memoryWriteGate: false }, corpusCaptureEnabled: true },
	])) as FastBrainStatus;
	expect(updated.corpusCaptureEnabled).toBe(true);
	expect(updated.points?.find((p) => p.key === "turnRouting")?.enabled).toBe(false);
	expect(updated.points?.find((p) => p.key === "memoryWriteGate")?.enabled).toBe(false);

	const exportRoot = await mkdtemp(join(tmpdir(), "nsh-fastbrain-export-"));
	onTestFinished(() => rm(exportRoot, { recursive: true, force: true }));
	const exportDir = await realpath(exportRoot);
	await expect(
		invoke("settings.exportFastBrainCorpus", [
			{ mode: "clean-open", destPath: join(agentDir, "exported-clean.jsonl") },
		]),
	).rejects.toThrow("private agent directory");
	const cleanPath = join(exportDir, "exported-clean.jsonl");
	expect(
		await invoke("settings.exportFastBrainCorpus", [{ mode: "clean-open", destPath: cleanPath }]),
	).toMatchObject({
		canceled: false,
		path: cleanPath,
		count: 2,
		mode: "clean-open",
	});
	expect((await readFile(cleanPath, "utf8")).trim().split("\n")).toHaveLength(2);
	const allPath = join(exportDir, "exported-all.jsonl");
	expect(await invoke("settings.exportFastBrainCorpus", [{ mode: "all", destPath: allPath }])).toMatchObject({
		canceled: false,
		path: allPath,
		count: 3,
		mode: "all",
	});
	expect(await invoke("settings.clearFastBrainCorpus", [])).toMatchObject({
		cleared: 2,
		corpusStats: { total: 0, withTeacher: 0, withOutcome: 0, byQuestion: {} },
	});
});

it("falls back to bundled @gyoungwe/pi-fastbrain in extensionRoots on a fresh empty agentDir", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "nsh-fastbrain-bundled-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "empty-agent");
	const extRoot = join(root, "bundled-ext");
	const pkgDir = join(extRoot, "@gyoungwe", "pi-fastbrain");
	await mkdir(agentDir, { recursive: true });
	await mkdir(pkgDir, { recursive: true });
	await writeFile(
		join(pkgDir, "package.json"),
		JSON.stringify({
			name: "@gyoungwe/pi-fastbrain",
			version: "0.2.0",
			pi: { extensions: ["./dist/index.mjs", "./dist/status.readonly.mjs"] },
			exports: { "./config": "./config.cjs", "./service": "./service.cjs" },
		}),
	);
	await writeFile(
		join(pkgDir, "config.cjs"),
		`exports.openConfig=()=>({ read:async()=>({mode:"local",keySet:false}), setKey:async()=>({mode:"local",keySet:false}), setMode:async(m)=>({mode:m,keySet:false}) });`,
	);
	await writeFile(
		join(pkgDir, "service.cjs"),
		`exports.openService=()=>({
  localLaya: {
    getStatus: async () => ({ installed: false, runtimeReady: false, platformSupported: true, modelId: null, modelSource: null, modelDir: null, diskBytes: 0, state: "not-installed" }),
    install: async () => ({ installed: true, runtimeReady: true, platformSupported: true, modelId: "laya", modelSource: "bundled", modelDir: "/tmp/m", diskBytes: 10, state: "ready" }),
    cancel: async () => undefined,
    uninstall: async () => ({ installed: false, runtimeReady: false, platformSupported: true, modelId: null, modelSource: null, modelDir: null, diskBytes: 0, state: "not-installed" }),
    importLocalModelDir: async (d) => ({ installed: true, runtimeReady: true, platformSupported: true, modelId: "laya", modelSource: "local", modelDir: d, diskBytes: 10, state: "ready" }),
    onProgress: () => () => undefined,
    dispose: async () => undefined,
  },
});`,
	);
	const { loadFastbrain } = await import("../extensions/fastbrain");
	const service = loadFastbrain(() => agentDir, [extRoot]);
	expect(service).toBeDefined();
	const { invoke } = createNshRouter({
		agentDir,
		backend: { localLaya: service?.localLaya },
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		extensionRoots: [extRoot],
		emitEvent: () => undefined,
	});
	expect(await invoke("settings.getFastBrain", [])).toMatchObject({ installed: true, mode: "local" });
	expect(await invoke("settings.getLocalLayaStatus", [])).toMatchObject({
		installed: false,
		platformSupported: true,
		state: "not-installed",
	});
});
