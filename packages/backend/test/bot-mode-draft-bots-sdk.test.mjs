import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { startHostDispatch } from "../src/dispatch/host";
import { createBackgroundJobsService } from "../src/services/p5-background-jobs-service";
import { BRIEF, botModeHost, call, say, text } from "./fixtures/bot-mode-host.mjs";

// T673 scenario 10, new semantics since T676: the literature and knowledge bots are no longer drafts.
// They are in the roster as ready and among the agents offered for dispatch (subagent tool, panel, @
// picker and settings all use the same discovery); dispatching them from the main session runs them with
// a brief and a handoff; a host-signed channel message to each wakes it and the run completes.

const hosts = [];
afterEach(async () => {
	for (const host of hosts.splice(0).reverse()) await host.dispose();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const BOTS = ["literature", "knowledge"];
const REPORT = call("handoff_report", {
	verdict: "pass",
	summary: "nothing new",
	evidence: [{ kind: "check", tool: "search", item: "1", outcome: "no hits", label: "search 1" }],
});

it("offers the literature and knowledge bots, runs them from the main session and from the channel", async () => {
	const host = await botModeHost();
	hosts.push(host);
	const { backend, agentDir, home, cwd } = host;

	const roster = await backend.bots.catalog(cwd, true);
	for (const id of BOTS) expect(roster.find((entry) => entry.bot.id === id)?.bot.state).toBe("ready");
	const offered = (await backend.bots.discover(cwd, { projectTrusted: true })).map((agent) => agent.name);
	expect(offered).toEqual(expect.arrayContaining(["analysis", "review", ...BOTS]));

	await host.turn("Ask the literature and knowledge bots", [
		call("subagent", { agent: "literature", task: "find papers", brief: BRIEF }),
		REPORT,
		say("literature done"),
		call("subagent", { agent: "knowledge", task: "check the wiki", brief: BRIEF }),
		REPORT,
		say("knowledge done"),
		say("main done"),
	]);
	const ran = host.results("subagent");
	expect(ran.map((m) => m.isError)).toEqual([false, false]);
	expect(text(ran[0])).toContain("literature done");
	expect(text(ran[1])).toContain("knowledge done");

	await createBackgroundJobsService({ agentDir, clock: () => new Date() }).setEnabled(
		join(home, ".drone", "daily"),
		true,
	);
	const disposables = [];
	const service = startHostDispatch(backend, { registerDisposable: (d) => disposables.push(d) }, {});
	hosts.push({ dispose: async () => Promise.all(disposables.map((d) => d.dispose())) });
	for (const id of BOTS) {
		const completed = new Promise((resolve) => {
			const off = service.onEvent((event) => {
				if (event.botId !== id || !["completed", "failed", "rejected"].includes(event.kind)) return;
				off();
				resolve(event);
			});
		});
		host.faux.setResponses([REPORT, say(`${id} channel done`)]);
		await service.post("lab", `@${id} summarise new scATAC preprints`);
		expect(await completed).toMatchObject({ kind: "completed", botId: id, verdict: "pass" });
	}
	for (const id of BOTS) expect((await backend.bots.index().list(id)).total).toBe(2);
	const events = (await service.listEvents({})).events.reverse();
	expect(events.filter((event) => event.kind === "rejected")).toEqual([]);
	console.info(
		`[T676 scenario 10] offered: ${offered.join(", ")}; events: ${events.map((e) => `${e.kind}:${e.botId}`).join(" | ")}`,
	);
});
