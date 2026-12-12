import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it, vi } from "vitest";
import { createBackend } from "../create-backend";
import { readBundledExtensions } from "../extensions/bundled";
import { mcpSettings } from "../session-engine/mcp-settings";
import { extensionFilter } from "./extension-state";
import * as native from "./handlers/native-auth";
import { createNshRouter } from "./router";

const home = await vi.hoisted(async () => {
	const { mkdtemp } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const dir = await mkdtemp(`${tmpdir()}/nsh-settings-`);
	vi.stubEnv("HOME", dir);
	vi.stubEnv("PI_CODING_AGENT_DIR", `${dir}/agent`);
	return dir;
});
const agentDir = join(home, "agent");
const roots = [fileURLToPath(new URL("../../../desktop/extension-packages/node_modules", import.meta.url))];
await mkdir(agentDir);
const ctx = {
	agentDir,
	defaultCwd: home,
	workspaceRoots: new Set([home]),
	extensionRoots: roots,
	emitEvent: () => undefined,
};
afterAll(async () => {
	vi.unstubAllEnvs();
	await rm(home, { recursive: true, force: true });
});

function pdf() {
	let data = "%PDF-1.4\n";
	const offsets = [];
	for (const obj of [
		"<</Type/Catalog/Pages 2 0 R>>",
		"<</Type/Pages/Kids [3 0 R]/Count 1>>",
		"<</Type/Page/Parent 2 0 R/MediaBox [0 0 400 600]/Resources <<>>>>",
		"<</Title (Sample Research Article)/Author (Sample Author)>>",
	]) {
		offsets.push(data.length);
		data += `${offsets.length} 0 obj\n${obj}\nendobj\n`;
	}
	return `${data}xref\n0 5\n0000000000 65535 f \n${offsets.map((x) => `${String(x).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<</Size 5/Root 1 0 R/Info 4 0 R>>\nstartxref\n${data.length}\n%%EOF\n`;
}
it("imports PDF metadata once by content and rejects aliases and private files", async () => {
	const { invoke } = createNshRouter({ ...ctx, backend: {} });
	const folder = await mkdtemp(join(home, "Downloads-"));
	const file = join(folder, "A paper.PDF");
	await writeFile(file, pdf());
	await writeFile(join(folder, "copy.pdf"), pdf());
	await symlink(file, join(folder, "alias.pdf"));
	const rows = await invoke("literature.importPaths", [{ paths: [folder, file], category: "sample" }]);
	expect(rows).toMatchObject([
		{
			title: "Sample Research Article",
			authors: "Sample Author",
			category: "sample",
			verification: "pending",
		},
	]);
	await invoke("literature.importPaths", [{ paths: [file] }]);
	expect(await invoke("literature.list", [])).toHaveLength(1);
	for (const path of ["x.pdf", agentDir, join(folder, "alias.pdf")])
		await expect(invoke("literature.importPaths", [{ paths: [path] }])).rejects.toThrow();
});
it("persists extension state and blocks factory execution", async () => {
	const { invoke } = createNshRouter({ ...ctx, backend: {} });
	const filter = extensionFilter(agentDir, roots);
	const entry = readBundledExtensions(roots).find((p) => p.key === "pi-studio")?.entries[0];
	if (!entry) throw Error("Missing studio");
	await invoke("settings.setExtensionEnabled", ["pi-studio", false]);
	expect(await filter(entry)).toBeTypeOf("function");
	expect(await createNshRouter({ ...ctx, backend: {} }).invoke("extensions.listBuiltin", [])).toContainEqual(
		expect.objectContaining({ id: "pi-studio", enabled: false, source: "builtin" }),
	);
	await invoke("settings.setExtensionEnabled", ["pi-studio", true]);
	expect(await filter(entry)).toBeUndefined();
});
it("uses native MCP config, never returns credentials and routes OAuth only to known servers", async () => {
	const { invoke } = createNshRouter({ ...ctx, backend: {} });
	const prompt = vi
		.spyOn(native, "nativePrompt")
		.mockResolvedValueOnce("sample")
		.mockResolvedValueOnce("https://example.invalid/mcp");
	try {
		expect(await invoke("settings.addMcpServer", [])).toMatchObject({ id: "sample", enabled: true });
		expect(await invoke("settings.listConnectors", [])).toEqual([
			{ id: "sample", name: "sample", connected: false },
		]);
		await expect(invoke("settings.authorizeConnector", ["missing"])).rejects.toThrow();
		expect(await invoke("settings.toggleIntegration", ["sample", false])).toMatchObject({ enabled: false });
		await expect(invoke("settings.listMcpTools", ["sample"])).rejects.toThrow();
		await invoke("settings.removeMcpServer", ["sample"]);
		expect(mcpSettings(agentDir).list()).toEqual([]);
	} finally {
		prompt.mockRestore();
	}
});
it("migrates hidden models once and persists explicit choices and runtime overrides", async () => {
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				fixture: {
					api: "openai-completions",
					baseUrl: "http://127.0.0.1:1/v1",
					apiKey: randomUUID(),
					models: [
						{ id: "a", name: "Alpha" },
						{ id: "b", name: "Beta" },
					],
				},
			},
		}),
		{ mode: 0o600 },
	);
	const backend = createBackend({ dailyDiscovery: false, defaultCwd: home });
	try {
		await backend.sessions.init();
		const { invoke } = createNshRouter({ ...ctx, backend });
		const a = (enabled: boolean) =>
			expect.objectContaining({ provider: "fixture", providerName: "Fixture", id: "a", enabled });
		expect(await invoke("settings.listModels", [])).toContainEqual(a(false));
		await backend.models.setModelHidden("fixture", "b", true);
		expect(await invoke("settings.listModels", [])).toContainEqual(a(true));
		expect(await invoke("settings.toggleModelEnabled", ["fixture/a", false])).toContainEqual(a(false));
		expect(await invoke("settings.toggleModelEnabled", ["fixture/a", true])).toContainEqual(a(true));
		await invoke("settings.configureModel", ["fixture/a", { contextWindow: 16384, supportsVision: true }]);
		expect(await invoke("settings.listModels", [])).toContainEqual(
			expect.objectContaining({ id: "a", contextWindow: 16384, supportsVision: true }),
		);
		await expect(invoke("settings.authorizeProvider", ["fixture", "oauth"])).rejects.toThrow();
	} finally {
		await backend.dispose();
	}
});

it("stores host-entered keys privately and caches only real Chinese summaries", async () => {
	const backend = createBackend({ dailyDiscovery: false, defaultCwd: home });
	try {
		await backend.sessions.init();
		await native.authorize(
			backend,
			{ provider: "fixture", label: "Fixture", authKind: "api-key", connected: false },
			async () => randomUUID(),
		);
		expect((await stat(join(agentDir, "auth.json"))).mode & 0o777).toBe(0o600);
		const skill = {
			name: "demo",
			description: "Find papers",
			scope: "user" as const,
			source: "npm:demo",
			repository: "https://example.invalid/demo",
			path: "SKILL.md",
			disableModelInvocation: false,
		};
		vi.spyOn(backend.sessions, "listSlashCommandsForCwd").mockResolvedValue([
			{ skill, name: "demo", description: skill.description, source: "skill", supported: true },
		]);
		const completeSummary = vi.fn(async () => '["查找文献"]');
		const { invoke } = createNshRouter({ ...ctx, backend: { ...backend, completeSummary } });
		expect(await invoke("settings.listSkills", [])).toMatchObject([
			{ summarySource: "original", repo: skill.repository, updatable: true },
		]);
		await backend.models.setSummaryModel("fixture/a");
		for (let i = 0; i < 2; i++)
			expect(await invoke("settings.listSkills", [])).toMatchObject([
				{ summarySource: "generated", summaryZh: "查找文献" },
			]);
		expect(completeSummary).toHaveBeenCalledTimes(1);
	} finally {
		await backend.dispose();
	}
});

it("discovers live Pi MCP tools with per-tool and server exposure", async () => {
	const dir = await mkdtemp(join(home, "mcp-"));
	const script = join(dir, "fixture.mjs");
	await writeFile(
		script,
		`import {createInterface} from "node:readline"
 for await(const line of createInterface({input:process.stdin})){
 const q=JSON.parse(line)
 if(q.id===undefined)continue
 const result=q.method==="initialize"?{protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"}}:{tools:["count","read"].map(name=>({name,inputSchema:{type:"object",properties:{}}}))}
 console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,result}))
 }`,
	);
	await writeFile(
		join(dir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				fixture: {
					command: process.execPath,
					args: [script],
					exposure: "deferred",
					toolExposure: { count: "direct" },
				},
			},
		}),
	);
	const { invoke } = createNshRouter({ ...ctx, agentDir: dir, backend: {} });
	expect(await invoke("settings.listMcpTools", ["fixture"])).toEqual([
		{ name: "count", exposure: "direct" },
		{ name: "read", exposure: "deferred" },
	]);
});
