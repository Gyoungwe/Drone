import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it, vi } from "vitest";
import { pdf } from "../../test/helpers/pdf-fixture";
import { bundledDigest } from "../bots/catalog";
import { createBackend } from "../create-backend";
import { routineIds } from "../dispatch/routines";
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
const roots = [fileURLToPath(new URL("../../../../extension-packages/node_modules", import.meta.url))];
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

const PNG_B64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
it("imports PDF metadata once by content and rejects aliases and private files", async () => {
	const callHost = async (_: string, args: unknown[]) => {
		const { outputDir, pages } = args[0] as { outputDir: string; pages: number[] };
		const out = join(outputDir, `page-${pages[0]}.png`);
		await writeFile(out, Buffer.from(PNG_B64, "base64"));
		return { totalPages: 1, pages: [{ page: pages[0], path: out }] };
	};
	const { invoke } = createNshRouter({ ...ctx, callHost, backend: {} });
	const folder = await mkdtemp(join(home, "Downloads-"));
	const file = join(folder, "A paper.PDF");
	await writeFile(file, pdf());
	await writeFile(join(folder, "copy.pdf"), pdf());
	await symlink(file, join(folder, "alias.pdf"));
	const rows = await invoke("literature.importPaths", [{ paths: [folder, file], category: "sample" }]);
	const [record] = rows as { id: string }[];
	if (!record) throw Error("Missing imported PDF");
	const page = await invoke("literature.previewUrl", [record.id, 1]);
	expect(page).toMatchObject({ pages: 1, html: expect.stringMatching(/data:image\/(?:png|jpeg);base64,/) });
	await expect(invoke("literature.previewUrl", [record.id, 2])).rejects.toThrow();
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
	expect(page).toMatchObject({ html: expect.stringContaining("default-src 'none'") });
	for (const path of [file, join(folder, "copy.pdf")]) await writeFile(path, `${pdf()}\n%changed`);
	await expect(invoke("literature.previewUrl", [record.id, 1])).rejects.toThrow();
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
async function modelBackend() {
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

	const dir = join(home, "bundled");
	await mkdir(dir, { recursive: true });
	const file = "---\nid: analysis\nname: analysis\ndescription: Analysis\ntools: []\n---\nTest";
	await writeFile(join(dir, "analysis.md"), file);
	return createBackend({
		bundledBots: { dir, digests: { "analysis.md": bundledDigest(file) } },
		dailyDiscovery: false,
		defaultCwd: home,
		desktopIntegration: { extensionPackageRoots: roots, additionalSkillPaths: [], appendSystemPrompt: [] },
	});
}
it("migrates hidden models once and persists explicit choices and runtime overrides", async () => {
	const backend = await modelBackend();
	try {
		await backend.sessions.init();
		const { invoke } = createNshRouter({ ...ctx, backend });
		const a = (enabled: boolean) =>
			expect.objectContaining({ provider: "fixture", providerName: "Fixture", id: "a", enabled });
		expect(await invoke("settings.listModels", [])).toContainEqual(a(true));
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
		const auth = await stat(join(agentDir, "auth.json"));
		expect(auth.isFile()).toBe(true);
		if (process.platform !== "win32") expect(auth.mode & 0o777).toBe(0o600);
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

it("uses only checked models for bot sessions and persists fallback across router restarts", async () => {
	const backend = await modelBackend();

	try {
		await backend.sessions.init();
		await backend.bots.save({
			id: "main",
			name: "main",
			description: "Main",
			prompt: "Test",
			tools: [],
			schedule: [],
			playbooks: [],
		});
		const routes = () => createNshRouter({ ...ctx, backend });
		const { invoke } = routes();
		const main = (model: string | null, modelFallback = false) =>
			expect.objectContaining({ id: "main", model, modelFallback });
		await invoke("settings.toggleModelEnabled", ["fixture/b", false]);
		expect(await invoke("ops.listBots", [])).toContainEqual(main(null));
		await expect(invoke("ops.setBotModel", ["main", "fixture/b"])).rejects.toMatchObject({
			code: "MODEL_NOT_ENABLED",
		});
		await invoke("settings.toggleModelEnabled", ["fixture/a", true]);
		await invoke("settings.patch", [{ defaultModel: "fixture/a" }]);
		await invoke("settings.toggleModelEnabled", ["fixture/b", true]);
		await invoke("ops.setBotModel", ["main", "fixture/b"]);
		expect((await backend.bots.get({ id: "main" }))?.model).toBe("fixture/b");
		expect(await routes().invoke("ops.listBots", [])).toContainEqual(main("fixture/b"));
		const start = vi.spyOn(backend.sessions, "createSession");
		await invoke("sessions.create", [{ cwd: home, botId: "bee" }]);
		expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ initialBotId: "main" }));
		expect((await start.mock.results.at(-1)?.value)?.model).toMatchObject({
			provider: "fixture",
			modelId: "b",
		});
		await invoke("settings.toggleModelEnabled", ["fixture/b", false]);
		expect(await routes().invoke("ops.listBots", [])).toContainEqual(main(null, true));
		expect((await backend.bots.get({ id: "main" }))?.model).toBeUndefined();
		await invoke("sessions.create", [{ cwd: home }]);
		expect((await start.mock.results.at(-1)?.value)?.model).toMatchObject({
			provider: "fixture",
			modelId: "a",
		});
		await invoke("settings.toggleModelEnabled", ["fixture/b", true]);
		expect(await invoke("ops.listBots", [])).toContainEqual(main(null, true));
		await invoke("ops.setBotModel", ["main", null]);
		expect(await invoke("ops.listBots", [])).toContainEqual(main(null));
	} finally {
		await backend.dispose();
	}
});

it("uses a persisted override for a shipped bot without replacing its signed definition", async () => {
	const backend = await modelBackend();
	try {
		await backend.sessions.init();
		const { invoke } = createNshRouter({ ...ctx, backend });
		await invoke("settings.toggleModelEnabled", ["fixture/a", true]);
		await invoke("settings.toggleModelEnabled", ["fixture/b", true]);
		await invoke("settings.patch", [{ defaultModel: "fixture/a" }]);
		await invoke("ops.setBotModel", ["analysis", "fixture/b"]);
		expect(await backend.models.getSubagentModel("analysis")).toBe("fixture/b");
		expect(await backend.bots.get({ id: "analysis" })).toMatchObject({ source: "builtin" });
		const start = vi.spyOn(backend.sessions, "createSession");
		await invoke("sessions.create", [{ cwd: home, botId: "beetle" }]);
		expect(start).toHaveBeenLastCalledWith(
			expect.objectContaining({ initialBotId: "analysis", provider: "fixture", modelId: "b" }),
		);
		expect((await start.mock.results.at(-1)?.value)?.model).toMatchObject({
			provider: "fixture",
			modelId: "b",
		});
		await invoke("settings.toggleModelEnabled", ["fixture/b", false]);
		expect(await backend.models.getSubagentModel("analysis")).toBeUndefined();
		expect(await invoke("ops.listBots", [])).toContainEqual(
			expect.objectContaining({ id: "analysis", model: null, modelFallback: true }),
		);
		await invoke("sessions.create", [{ cwd: home, botId: "analysis" }]);
		expect((await start.mock.results.at(-1)?.value)?.model).toMatchObject({
			provider: "fixture",
			modelId: "a",
		});
	} finally {
		await backend.dispose();
	}
});

it("refuses schedule and soul edits that would approve an unreviewed bot", async () => {
	const backend = await modelBackend();
	try {
		await backend.sessions.init();
		const dir = join(agentDir, "agents");
		await mkdir(dir, { recursive: true });
		await writeFile(
			join(dir, "unreviewed.md"),
			"---\nid: unreviewed\nname: unreviewed\ndescription: Pending\ntools: [bash]\n---\nTest",
		);
		const { invoke } = createNshRouter({ ...ctx, backend });
		const schedule = { botId: "unreviewed", title: "nightly", rhythm: "每天 09:00" };
		await expect(invoke("ops.createSchedule", [schedule])).rejects.toMatchObject({ code: "BOT_UNAPPROVED" });
		await expect(invoke("ops.updateBotDoc", ["unreviewed", "soul", "x"])).rejects.toMatchObject({
			code: "BOT_UNAPPROVED",
		});
		expect((await backend.bots.get({ id: "unreviewed" }))?.approval).toBe("pending");
	} finally {
		await backend.dispose();
	}
});

it("isolates equal-named schedules by bot and rejects all pending schedule actions", async () => {
	const backend = await modelBackend();
	try {
		await backend.sessions.init();
		const { invoke } = createNshRouter({ ...ctx, backend });
		const schedule = [{ name: "x", task: "T", frequency: "daily" as const, time: "09:00", enabled: true }];
		const bot = { prompt: "Test", tools: [], schedule, playbooks: [] };
		for (const id of ["reviewed", "unverified"]) {
			await backend.bots.save({ ...bot, id, name: id, description: id });
		}
		await appendFile(join(agentDir, "agents", "unverified.md"), "\nChanged");
		const [pending] = routineIds("unverified", schedule);
		const [approved] = routineIds("reviewed", schedule);
		const check = async (expected: typeof schedule) => {
			expect(await backend.bots.get({ id: "unverified" })).toMatchObject({ approval: "pending", schedule });
			expect(await backend.bots.get({ id: "reviewed" })).toMatchObject({
				approval: "approved",
				schedule: expected,
			});
		};
		await check(schedule);
		const patch = { botId: "unverified", enabled: false };
		for (const op of ["updateSchedule", "deleteSchedule", "triggerScheduleNow"]) {
			await expect(
				invoke(`ops.${op}`, op === "updateSchedule" ? [pending, patch] : [pending]),
			).rejects.toMatchObject({ code: "BOT_UNAPPROVED" });
			await check(schedule);
		}
		await invoke("ops.updateSchedule", [approved, patch]);
		await check(schedule.map((entry) => ({ ...entry, enabled: false })));
		await invoke("ops.deleteSchedule", [approved]);
		await check([]);
	} finally {
		await backend.dispose();
	}
});

it("does not approve an unreviewed bot while setting its model", async () => {
	const backend = await modelBackend();
	try {
		await backend.sessions.init();
		const dir = join(agentDir, "agents");
		await mkdir(dir, { recursive: true });
		const md = "---\nid: pending\nname: pending\ndescription: Pending\ntools: []\n---\nTest";
		await writeFile(join(dir, "pending.md"), md);
		const { invoke } = createNshRouter({ ...ctx, backend });
		expect((await backend.bots.get({ id: "pending" }))?.approval).toBe("pending");
		await invoke("settings.toggleModelEnabled", ["fixture/a", true]);
		await invoke("ops.setBotModel", ["pending", "fixture/a"]);
		expect((await backend.bots.get({ id: "pending" }))?.approval).toBe("pending");
		const bots = await invoke("ops.listBots", []);
		expect(bots).toContainEqual(expect.objectContaining({ id: "pending", model: "fixture/a" }));
	} finally {
		await backend.dispose();
	}
});
