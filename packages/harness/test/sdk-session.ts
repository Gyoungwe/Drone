/**
 * Shared plain-Pi session setup for the contract tests (SDK 1.7, faux model): the harness is installed the way
 * `pi install <dir>` does it — a local package in `<agentDir>/settings.json` — and a fake host extension plays
 * the Drone side of `pi.events`. Index files live in a temporary agentDir; nothing touches the real `~/.pi`.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	type ExtensionUIContext,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, vi } from "vitest";
import { CONTRIBUTE_CHANNEL, type ContributeRequest } from "../src/index.ts";

const HARNESS_DIR = join(import.meta.dirname, "..");
export const roots: string[] = [];
const sessions: AgentSession[] = [];

interface TestSessionOptions {
	provider?: string;
	uiContext?: ExtensionUIContext;
}
afterEach(async () => {
	for (const session of sessions.splice(0)) session.dispose();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** `frontmatter` adds lines inside the frontmatter, e.g. a `metadata:` block. */
export async function writeSkill(
	agentDir: string,
	name: string,
	description: string,
	frontmatter = "",
): Promise<string> {
	const dir = join(agentDir, "skills", name);
	await mkdir(dir, { recursive: true });
	const file = join(dir, "SKILL.md");
	await writeFile(file, `---\nname: ${name}\ndescription: ${description}\n${frontmatter}---\n\n# ${name}\n`);
	return file;
}

/** Fake Drone host: a connector that answers the contribute request inside the emit, and a late one that does not. */
function fakeHost(late: { error?: unknown }): ExtensionFactory {
	return (pi) => {
		pi.events.on(CONTRIBUTE_CHANNEL, (data) => {
			const request = data as ContributeRequest;
			request.contribute([
				{ name: "zotero-library", description: "Zotero 文献库连接器", domain: "knowledge-base" },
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
export async function setup(
	extra: ExtensionFactory[] = [],
	installed = true,
	options: TestSessionOptions = {},
) {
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
	vi.stubEnv("USERPROFILE", root);
	vi.stubEnv("TYPESAFE_API_KEY", "");
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: options.provider ?? "harness-faux", tokensPerSecond: 0 });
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
	await session.bindExtensions(options.uiContext ? { uiContext: options.uiContext } : {});
	const indexDir = join(agentDir, "drone", "capability-index");
	return { root, agentDir, indexDir, session, faux, scanpy, late, runtime };
}

/** Skills the model saw on its latest request: the last `<available_skills>` block among system messages. */
export function skillNames(session: AgentSession): string[] {
	const system = session.messages
		.filter((message) => message.role === "system")
		.map((message) => JSON.stringify(message))
		.join("\n");
	const blocks = [...system.matchAll(/<available_skills>([\s\S]*?)<\/available_skills>/g)];
	const last = blocks.at(-1)?.[1] ?? "";
	return [...last.matchAll(/<name>([^<]+)<\/name>/g)].map((match) => match[1] ?? "");
}

export async function readIndexNames(indexDir: string): Promise<string[]> {
	const index = JSON.parse(await readFile(join(indexDir, "index.json"), "utf8")) as {
		entries: { key: string }[];
	};
	return index.entries.map((entry) => entry.key);
}
