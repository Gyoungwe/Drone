import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { CHANNEL_MESSAGE_MAX, type DispatchEvent, USER_CHANNEL_TOPIC } from "@drone/shared";
import { afterEach, expect, it } from "vitest";
import type { BotEntry } from "../src/bots/catalog";
import { globalChannelRoot } from "../src/dispatch/channel";
import type { DispatchHost, DispatchRunInput } from "../src/dispatch/dispatcher";
import { DispatchService } from "../src/dispatch/service";

// T671 acceptance 3 (backend half): a message the user sends from the bot page is signed by the host,
// lands in the global channel and wakes the bot through the dispatcher's normal rules; an unconfirmed
// user bot waits; control characters are stripped, empty or over-long text is refused; and no model
// tool or plugin path reaches the method.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const bot = (id: string, source: BotEntry["source"]): BotEntry => ({
	name: id,
	description: "",
	tools: ["read"],
	systemPrompt: "",
	source,
	path: `/defs/${id}.md`,
	bot: {
		id,
		state: source === "builtin" ? "ready" : "unapproved",
		issues: [],
		approval: source === "builtin" ? "builtin" : "pending",
		digest: "d".repeat(64),
		confirmedBefore: false,
		main: false,
		overridesBuiltin: false,
	},
});

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "drone-user-message-"));
	const agentDir = join(root, "agent");
	await mkdir(agentDir);
	const runs: DispatchRunInput[] = [];
	const bots = new Map([
		["literature", bot("literature", "builtin")],
		["mine", bot("mine", "user")],
	]);
	const host: DispatchHost = {
		findBot: async (id) => bots.get(id),
		isConfirmed: () => false,
		background: async () => ({ enabled: true, exhausted: false }),
		recordUsage: async () => undefined,
		projectTrusted: () => true,
		dailyDir: join(root, "daily"),
		run: async (input) => {
			runs.push(input);
			return { exitCode: 0 };
		},
	};
	const service = new DispatchService({
		agentDir,
		host,
		routineBots: async () => [],
		channelIntervalMs: 60_000,
		handoffs: { get: async () => null, markHandled: async (id) => Promise.reject(new Error(id)) },
	});
	await service.start();
	cleanups.push(async () => {
		await service.stop();
		await rm(root, { recursive: true, force: true });
	});
	const events = async () => (await service.listEvents({ limit: 200 })).events.reverse();
	const file = join(globalChannelRoot(agentDir), USER_CHANNEL_TOPIC, "MESSAGES.md");
	const nextKind = (kind: DispatchEvent["kind"]) =>
		new Promise<DispatchEvent>((resolve) => {
			const off = service.onEvent((event) => {
				if (event.kind !== kind) return;
				off();
				resolve(event);
			});
		});
	return { service, runs, events, file, nextKind };
}

it("signs the user's message, writes it to the global channel and wakes only the addressed bot", async () => {
	const { service, runs, events, file, nextKind } = await setup();
	const done = nextKind("completed");
	await service.postUserMessage({ botId: "literature", text: "看看今天的新预印本\n@mine 也顺便看一下" });
	await done;
	const written = await readFile(file, "utf8");
	expect(written).toMatch(
		/^## \S+ · host · sig=[0-9a-f]{64}\n\n@literature\n看看今天的新预印本\n@mine 也顺便看一下\n/u,
	);
	expect(runs).toHaveLength(1);
	expect(runs[0]?.agent.bot.id).toBe("literature");
	expect(runs[0]?.trigger).toMatchObject({
		by: "host",
		source: "channel",
		triggerId: `${USER_CHANNEL_TOPIC}#1`,
	});
	expect((await events()).map((event) => [event.kind, event.botId])).toEqual([
		["received", "literature"],
		["started", "literature"],
		["completed", "literature"],
	]);
});

it("an unconfirmed user bot waits for confirmation and nothing runs", async () => {
	const { service, runs, events, nextKind } = await setup();
	const waiting = nextKind("awaiting-confirmation");
	await service.postUserMessage({ botId: "mine", text: "summarise yesterday" });
	await waiting;
	await service.dispatcher.pump();
	expect(runs).toEqual([]);
	expect((await events()).map((event) => event.kind)).toEqual(["received", "awaiting-confirmation"]);
	expect((await service.catchUp()).waiting.map((item) => [item.kind, item.botId])).toEqual([
		["awaiting-confirmation", "mine"],
	]);
});

it("strips control and direction characters, and refuses empty or over-long text without writing", async () => {
	const { service, runs, file, nextKind } = await setup();
	const done = nextKind("completed");
	await service.postUserMessage({ botId: "literature", text: "\u0007看‮看\u001b[31m新文献⁦" });
	await done;
	expect(runs[0]?.brief.goal).toBe("@literature\n看看[31m新文献");
	const before = await readFile(file, "utf8");
	await expect(service.postUserMessage({ botId: "literature", text: "\u0007‮ \n" })).rejects.toThrow(
		/^channel-message-empty:/u,
	);
	await expect(
		service.postUserMessage({ botId: "literature", text: "长".repeat(CHANNEL_MESSAGE_MAX + 1) }),
	).rejects.toThrow(/^channel-message-too-long:/u);
	await expect(service.postUserMessage({ botId: "../etc", text: "x" })).rejects.toThrow(
		/^channel-bot-invalid:/u,
	);
	expect(await readFile(file, "utf8")).toBe(before);
	// The limit counts after stripping: 4000 visible characters plus control characters is accepted.
	await service.postUserMessage({ botId: "mine", text: `${"长".repeat(CHANNEL_MESSAGE_MAX)}\u0007` });
});

it("no model tool, session extension or plugin path can reach the user's send method", async () => {
	const src = join(__dirname, "..", "src");
	const hits: string[] = [];
	const walk = async (dir: string): Promise<void> => {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) await walk(path);
			else if (
				/\.ts$/u.test(entry.name) &&
				/postUserMessage|\.post\(USER_CHANNEL_TOPIC/u.test(await readFile(path, "utf8"))
			)
				hits.push(relative(src, path));
		}
	};
	await walk(src);
	// Only the dispatch service defines it; the desktop main process calls it from the main frame only.
	expect(hits.sort()).toEqual(["dispatch/service.ts"]);
	const tools = await readdir(join(src, "tools"), { recursive: true });
	for (const name of tools.filter((file) => file.endsWith(".ts"))) {
		const text = await readFile(join(src, "tools", name), "utf8");
		expect(text, name).not.toMatch(/dispatch\/service|DispatchService|USER_CHANNEL_TOPIC/u);
	}
});
