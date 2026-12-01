import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createHostDispatchHost, routineBots } from "../src/dispatch/host";
import { DispatchService } from "../src/dispatch/service";
import { createBackgroundJobsService } from "../src/services/p5-background-jobs-service";
import { botModeHost, call, say, text } from "./fixtures/bot-mode-host.mjs";

// T676 acceptance 3 (unattended): at night the dispatcher wakes the literature bot for its routine
// literature scan. It searches and reads with the read-only plugin tools, hands back two candidates, and
// the morning catch-up lists them as waiting for the user. Nothing is written: no project file, no
// approval request, no adoption in the handoff record. The host is wired the way startHostDispatch
// wires it, except for the injected clock.

const hosts = [];
afterEach(async () => {
	for (const host of hosts.splice(0).reverse()) await host.dispose();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const TZ = "Asia/Shanghai";
const at = (iso) => Date.parse(`${iso}+08:00`);
const RECEIPT = { kind: "receipt", id: "rcpt-1", label: "reading receipt rcpt-1" };
const CANDIDATES = [
	{
		kind: "research-note",
		title: "New scATAC preprint",
		body: "Benchmarks batch correction.",
		sources: [RECEIPT],
	},
	{
		kind: "zotero-item",
		title: "Lee 2026",
		body: "A preprint worth keeping for the review.",
		zotero: { title: "scATAC preprint scan", doi: "10.1234/lee.2026", date: "2026" },
		sources: [RECEIPT],
	},
];

/** A nightly literature scan routine on the shipped literature bot, in the project folder. */
const scheduleScan = (cwd) => async (bots) => {
	const path = join(bots, "literature.md");
	const routine = `{name: "preprint-scan", task: "Scan new scATAC preprints", frequency: daily, time: "02:00", enabled: true, project: "${cwd}"}`;
	await writeFile(path, (await readFile(path, "utf8")).replace("schedule: []", `schedule:\n  - ${routine}`));
};

/** The dispatcher wired as startHostDispatch wires it (with the read-only plugin stand-in), on a clock. */
function dispatchService(host, clock) {
	const { backend, agentDir } = host;
	return new DispatchService({
		agentDir,
		now: () => clock.now,
		timezone: TZ,
		host: createHostDispatchHost({
			agentDir,
			bots: backend.bots,
			runner: {
				nativeChildren: () => ({
					integration: backend.options.desktopIntegration.nativeRuntime,
					register: (entry) => backend.registerChildSession(entry),
				}),
				getModelRuntime: () => backend.getModelRuntime(),
				getSubagentModel: (name) => backend.modelSettings.getSubagentModel(name),
				traces: backend.traces,
			},
			trustDecision: (dir) => backend.projectTrust.store.get(dir),
			dailyDir: join(host.root, "daily"),
		}),
		routineBots: () => routineBots(backend.bots),
		handoffs: backend.bots.handoffs,
	});
}

it("an unattended routine produces candidates for the catch-up and writes nothing", async () => {
	const host = await botModeHost({
		readOnlyPlugins: true,
		editBots: async (bots, root) => scheduleScan(join(root, "project"))(bots),
		answer: () => "allow",
	});
	hosts.push(host);
	const { backend, agentDir, faux, cwd } = host;
	await createBackgroundJobsService({ agentDir, clock: () => new Date() }).setEnabled(cwd, true);
	const clock = { now: at("2026-12-01T01:00:00") };
	const service = dispatchService(host, clock);
	hosts.push({ dispose: () => service.stop() });
	const done = new Promise((resolve) => {
		const off = service.onEvent((event) => {
			if (event.kind !== "completed" && event.kind !== "failed") return;
			off();
			resolve(event);
		});
	});
	await service.start();
	const before = (await readdir(cwd)).sort();
	clock.now = at("2026-12-01T02:01:00");
	const seen = [];
	const lastResult = (context) => text(context.messages.filter((m) => m.role === "toolResult").at(-1));
	faux.setResponses([
		call("research_search_sources", { query: "scATAC batch" }),
		(context) => {
			seen.push(lastResult(context));
			return call("research_read_source", { path: "research-sources/paper.pdf" });
		},
		(context) => {
			seen.push(lastResult(context));
			return call("handoff_report", {
				verdict: "pass",
				summary: "2 worth keeping",
				evidence: [RECEIPT],
				candidates: CANDIDATES,
			});
		},
		say("done"),
	]);
	await service.clock.check();
	const event = await done;
	expect(seen).toEqual(["1 hit: research-sources/paper.pdf", expect.stringContaining("Receipt rcpt-1")]);
	expect(event).toMatchObject({
		kind: "completed",
		botId: "literature",
		routineName: "preprint-scan",
		verdict: "pass",
	});

	clock.now = at("2026-12-01T08:00:00");
	const catchUp = await service.catchUp();
	expect(catchUp.waiting.map((item) => [item.kind, item.botId, item.candidates])).toEqual([
		["candidates", "literature", 2],
	]);
	const record = await backend.bots.handoffs.get(catchUp.waiting[0]?.handoffId ?? "");
	expect(record).toMatchObject({
		fromBotId: null,
		signatureValid: true,
		trigger: { by: "host", source: "schedule" },
	});
	expect(record?.report?.candidates?.map((c) => c.title)).toEqual(CANDIDATES.map((c) => c.title));
	expect(record?.adoptions).toBeUndefined();
	expect(host.approvals).toEqual([]);
	expect((await readdir(cwd)).sort()).toEqual(before);
	console.info(`[T676 unattended] catch-up waiting: ${JSON.stringify(catchUp.waiting)}`);
}, 90_000);
