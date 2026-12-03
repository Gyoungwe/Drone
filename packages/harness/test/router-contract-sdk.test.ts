/**
 * Contract tests against plain Pi (SDK 1.7, faux model): the harness is installed the way `pi install <dir>`
 * does it — a local package in `<agentDir>/settings.json` — and a fake host extension plays the Drone side
 * of `pi.events`. Index files live in a temporary agentDir; nothing touches the real `~/.pi`.
 */
import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import { CONTRIBUTE_CHANNEL, type ContributeRequest, registerRouter } from "../src/index.ts";
import { EXPANDED_ENTRY } from "../src/router/expand.ts";
import type { PollWatcher } from "../src/router/watch.ts";

const HARNESS_DIR = join(import.meta.dirname, "..");
const roots: string[] = [];
const sessions: AgentSession[] = [];
afterEach(async () => {
	for (const session of sessions.splice(0)) session.dispose();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function writeSkill(agentDir: string, name: string, description: string): Promise<string> {
	const dir = join(agentDir, "skills", name);
	await mkdir(dir, { recursive: true });
	const file = join(dir, "SKILL.md");
	await writeFile(file, `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`);
	return file;
}

/** Fake Drone host: a connector that answers the contribute request inside the emit, and a late one that does not. */
function fakeHost(late: { error?: unknown }): ExtensionFactory {
	return (pi) => {
		pi.events.on(CONTRIBUTE_CHANNEL, (data) => {
			const request = data as ContributeRequest;
			request.contribute([
				{ name: "zotero-library", description: "Zotero 文献库连接器", domain: "knowledge" },
			]);
		});
		pi.events.on(CONTRIBUTE_CHANNEL, async (data) => {
			await Promise.resolve();
			try {
				(data as ContributeRequest).contribute([{ name: "late-connector", description: "too late" }]);
			} catch (error) {
				late.error = error;
			}
		});
	};
}

/** `installed`: load the package from settings like `pi install`; otherwise `extra` must register the router. */
async function setup(extra: ExtensionFactory[] = [], installed = true) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-harness-sdk-")));
	roots.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(cwd, { recursive: true });
	await mkdir(agentDir, { recursive: true });
	await writeFile(
		join(agentDir, "settings.json"),
		JSON.stringify({ packages: installed ? [HARNESS_DIR] : [] }),
	);
	const scanpy = await writeSkill(
		agentDir,
		"scanpy-clustering",
		"Single-cell RNA-seq clustering with scanpy.",
	);
	await writeSkill(agentDir, "volcano-plot-figures", "Publication-ready volcano plot figures.");
	await writeSkill(agentDir, "research-vault", "Read and update the research vault.");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("HOME", root);
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "harness-faux", tokensPerSecond: 0 });
	runtime.registerNativeProvider(faux.provider);
	vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValue(true);
	const late: { error?: unknown } = {};
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		extensionFactories: [fakeHost(late), ...extra],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		model: faux.getModel(),
		modelRuntime: runtime,
		resourceLoader,
		settingsManager,
		sessionManager: SessionManager.inMemory(cwd),
	});
	sessions.push(session);
	await session.bindExtensions({});
	const indexDir = join(agentDir, "drone", "capability-index");
	return { root, agentDir, indexDir, session, faux, scanpy, late };
}

/** Skills the model saw on its latest request: the last `<available_skills>` block among system messages. */
function skillNames(session: AgentSession): string[] {
	const system = session.messages
		.filter((message) => message.role === "system")
		.map((message) => JSON.stringify(message))
		.join("\n");
	const blocks = [...system.matchAll(/<available_skills>([\s\S]*?)<\/available_skills>/g)];
	const last = blocks.at(-1)?.[1] ?? "";
	return [...last.matchAll(/<name>([^<]+)<\/name>/g)].map((match) => match[1] ?? "");
}

async function readIndexNames(indexDir: string): Promise<string[]> {
	const index = JSON.parse(await readFile(join(indexDir, "index.json"), "utf8")) as {
		entries: { key: string }[];
	};
	return index.entries.map((entry) => entry.key);
}

it("works with only skills installed: level 0 lists the directory and resident skills, not the long tail", async () => {
	const { session, faux, indexDir, late } = await setup();
	faux.setResponses([fauxAssistantMessage("ok")]);
	await session.prompt("你好");
	expect(skillNames(session)).toEqual(["capability-directory", "research-vault"]);
	expect(JSON.stringify(session.messages)).toMatch(/single-cell 单细胞与转录组\(1\)/);
	expect(await readIndexNames(indexDir)).toEqual(
		expect.arrayContaining([
			"skill:scanpy-clustering",
			"skill:volcano-plot-figures",
			"connector:zotero-library",
		]),
	);
	expect(await readIndexNames(indexDir)).not.toContain("connector:late-connector");
	expect(String(late.error)).toMatch(/after the request completed/);
	expect(await readFile(join(indexDir, "domains", "knowledge.md"), "utf8")).toMatch(/zotero-library/);
});

it("capability_load expands a domain: exact paths come back and its skills are listed from then on", async () => {
	const { session, faux, scanpy } = await setup();
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("capability_load", { domains: ["single-cell"] }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("loaded"),
		fauxAssistantMessage("next"),
	]);
	await session.prompt("hello");
	const result = session.messages.find((message) => message.role === "toolResult");
	expect(JSON.stringify(result)).toContain(scanpy);
	await session.prompt("继续");
	expect(skillNames(session)).toContain("scanpy-clustering");
	expect(skillNames(session)).not.toContain("volcano-plot-figures");
});

it("rejects unknown domains as a tool error", async () => {
	const { session, faux } = await setup();
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("capability_load", { domains: ["nope"] }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await session.prompt("hello");
	const result = session.messages.find((message) => message.role === "toolResult");
	expect(result).toMatchObject({ isError: true });
	expect(JSON.stringify(result)).toMatch(/Unknown capability domain/);
});

it("injects a rule hint for a specific topic before the model answers, not after the run", async () => {
	const { session, faux } = await setup();
	faux.setResponses([fauxAssistantMessage("ok")]);
	await session.prompt("帮我做单细胞聚类分析");
	const roles = session.messages
		.filter((message) => message.role !== "system")
		.map((message) => (message.role === "custom" ? `custom:${message.customType}` : message.role));
	expect(roles).toEqual(["user", "custom:drone-route-hint", "assistant"]);
	const hint = session.messages.find((message) => message.role === "custom");
	expect(hint).toMatchObject({ display: false, details: { v: 1, domains: ["single-cell"], source: "rule" } });
});

it("expands the domain of a skill the user names (D7) without a model round trip", async () => {
	const { session, faux } = await setup();
	faux.setResponses([fauxAssistantMessage("ok")]);
	await session.prompt("用 volcano-plot-figures 画火山图");
	expect(skillNames(session)).toContain("volcano-plot-figures");
	const expanded = session.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom" && entry.customType === EXPANDED_ENTRY);
	expect(expanded).toMatchObject([{ data: { v: 1, domains: ["figures"], via: "named" } }]);
});

it("picks up a newly added skill after reload and on /capability-reindex", async () => {
	const { session, faux, agentDir, indexDir } = await setup();
	faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
	await session.prompt("hi");
	expect(await readIndexNames(indexDir)).not.toContain("skill:gget-lookup");
	await writeSkill(agentDir, "gget-lookup", "Query Ensembl and UniProt with gget.");
	await session.reload();
	await session.prompt("hi again");
	expect(await readIndexNames(indexDir)).toContain("skill:gget-lookup");
	expect(await readFile(join(indexDir, "domains", "bio-db.md"), "utf8")).toMatch(/gget-lookup/);
	await writeSkill(agentDir, "pymatgen-crystals", "Crystal structure analysis with pymatgen.");
	await session.reload();
	await session.prompt("/capability-reindex");
	expect(await readIndexNames(indexDir)).toContain("skill:pymatgen-crystals");
});

it("marks the index dirty on a poll hit and rebuilds on the next turn, in a configurable index directory", async () => {
	const listeners = new Map<string, Parameters<PollWatcher["watchFile"]>[2]>();
	const watcher: PollWatcher = {
		watchFile: (path, _options, listener) => listeners.set(path, listener),
		unwatchFile: (path) => listeners.delete(path),
	};
	const late: { register?: () => void } = {};
	const custom = join(tmpdir(), `drone-harness-custom-${process.pid}-${Date.now()}`);
	roots.push(custom);
	const { session, faux, agentDir } = await setup(
		[
			(pi) => registerRouter(pi, { indexDir: custom, watcher }),
			(pi) => {
				late.register = () =>
					pi.registerTool({
						name: "plot_volcano",
						label: "Volcano",
						description: "Draw a volcano plot figure.",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
			},
		],
		false,
	);
	faux.setResponses([
		fauxAssistantMessage("one"),
		fauxAssistantMessage("two"),
		fauxAssistantMessage("three"),
	]);
	await session.prompt("hi");
	expect(await readIndexNames(custom)).not.toContain("tool:plot_volcano");
	late.register?.();
	await session.prompt("hi");
	expect(await readIndexNames(custom)).not.toContain("tool:plot_volcano");
	const skills = join(agentDir, "skills");
	const hit = listeners.get(skills);
	if (!hit) throw new Error(`skills directory not polled: ${[...listeners.keys()].join(", ")}`);
	const stat = statSync(skills);
	hit({ ...stat, mtimeMs: stat.mtimeMs + 1 } as typeof stat, stat);
	await session.prompt("hi");
	expect(await readIndexNames(custom)).toContain("tool:plot_volcano");
	expect(await readFile(join(custom, "domains", "figures.md"), "utf8")).toMatch(/plot_volcano/);
});
