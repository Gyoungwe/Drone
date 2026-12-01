import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { startHostDispatch } from "../src/dispatch/host";
import { createBackgroundJobsService } from "../src/services/p5-background-jobs-service";
import { BRIEF, botModeHost, call, say, text } from "./fixtures/bot-mode-host.mjs";

// T673 scenario 10 (draft bots). The literature and knowledge bots are still drafts: they are in the roster
// as drafts but not among the agents offered for dispatch (subagent tool, panel, @ picker and settings all
// use the same discovery); dispatching them from the main session is refused before any model starts; a
// host-signed channel message to them is logged as rejected with the reason "bot-draft"; nothing runs.

const hosts = [];
afterEach(async () => {
	for (const host of hosts.splice(0).reverse()) await host.dispose();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const DRAFTS = ["literature", "knowledge"];

it("keeps the literature and knowledge bots as drafts: not offered, dispatch refused, channel wake rejected", async () => {
	const host = await botModeHost();
	hosts.push(host);
	const { backend, agentDir, home, cwd } = host;

	const roster = await backend.bots.catalog(cwd, true);
	for (const id of DRAFTS) expect(roster.find((entry) => entry.bot.id === id)?.bot.state).toBe("draft");
	const offered = (await backend.bots.discover(cwd, { projectTrusted: true })).map((agent) => agent.name);
	expect(offered).toEqual(expect.arrayContaining(["analysis", "review"]));
	for (const id of DRAFTS) expect(offered).not.toContain(id);

	await host.turn("Ask the literature and knowledge bots", [
		call("subagent", { agent: "literature", task: "find papers", brief: BRIEF }),
		call("subagent", { agent: "knowledge", task: "update the wiki", brief: BRIEF }),
		say("main done"),
	]);
	const refused = host.results("subagent");
	expect(refused.map((m) => m.isError)).toEqual([true, true]);
	expect(text(refused[0])).toContain('Unknown subagent agent "literature"');
	expect(text(refused[1])).toContain('Unknown subagent agent "knowledge"');

	await createBackgroundJobsService({ agentDir, clock: () => new Date() }).setEnabled(
		join(home, ".drone", "daily"),
		true,
	);
	const disposables = [];
	const service = startHostDispatch(backend, { registerDisposable: (d) => disposables.push(d) }, {});
	hosts.push({ dispose: async () => Promise.all(disposables.map((d) => d.dispose())) });
	const rejected = new Promise((resolve) => {
		const seen = [];
		const off = service.onEvent((event) => {
			if (event.kind !== "rejected") return;
			seen.push(event);
			if (seen.length < DRAFTS.length) return;
			off();
			resolve(seen);
		});
	});
	await service.post("lab", "@literature @knowledge summarise new scATAC preprints into the wiki");
	await rejected;
	const events = (await service.listEvents({})).events.reverse();
	expect(events.map((event) => `${event.kind}:${event.botId}`).sort()).toEqual(
		["received:literature", "received:knowledge", "rejected:literature", "rejected:knowledge"].sort(),
	);
	for (const event of events.filter((e) => e.kind === "rejected"))
		expect(event.reason).toBe("bot-draft: the bot is a draft and cannot run yet");
	for (const id of DRAFTS) expect((await backend.bots.index().list(id)).total).toBe(0);
	expect((await backend.bots.handoffs.list({ limit: 10 })).total).toBe(0);
	console.info(
		`[T673 scenario 10] offered: ${offered.join(", ")}; events: ${events.map((e) => `${e.kind}:${e.botId} ${e.reason ?? ""}`).join(" | ")}`,
	);
});
