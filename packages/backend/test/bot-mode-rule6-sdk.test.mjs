import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ROUTINE_RUN_MIN_SCORE } from "../src/decisions/questions";
import { createRoutineScreen } from "../src/decisions/routine-screening";
import { createHostDispatchHost, routineBots } from "../src/dispatch/host";
import { DispatchService } from "../src/dispatch/service";
import { createBackgroundJobsService } from "../src/services/p5-background-jobs-service";
import { confidentAnswers } from "./decision-fake-server";
import { botModeHost, call, say } from "./fixtures/bot-mode-host.mjs";

// T673 scenario 6 (rule 6: leave a trace when nobody watches; a catch-up in the morning). An injected
// clock drives one night (Asia/Shanghai): at 02:00 the analysis bot's "nightly-qc" routine runs and
// completes, its "preprint-scan" routine is screened out by the decision model (score below the
// threshold), its "batch-b" routine is skipped because background jobs are off in that project, and the
// review bot's hourly routine is found missed three times (the computer slept from 23:00). At 02:30 a
// host-signed channel message has the review bot recheck the QC table and it reports "issue"; at 03:00 a
// channel message wakes an unconfirmed user bot, which waits. At 08:00 the catch-up lists exactly the two
// things waiting for the user first, and the rest second; the screening scores are in the event log.
// The host is wired the way startHostDispatch wires it, except for the injected clock.

const hosts = [];
afterEach(async () => {
	for (const host of hosts.splice(0).reverse()) await host.dispose();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const TZ = "Asia/Shanghai";
const at = (iso) => Date.parse(`${iso}+08:00`);
const routine = (name, task, extra) =>
	`{name: "${name}", task: "${task}", frequency: ${extra.frequency ?? "daily"}, time: "${extra.time}", enabled: true, project: "${extra.project}"${extra.everyHours ? `, everyHours: ${extra.everyHours}` : ""}}`;
const MINE = "---\nid: mine\nname: mine\ndescription: my bot\ntools: [read]\n---\nAnswer briefly.\n";

/** Projects A (background on) and B (background off); schedules added to the shipped analysis and review bots. */
async function nightBots(bots, root) {
	const a = join(root, "project-a");
	const b = join(root, "project-b");
	for (const dir of [a, b]) await mkdir(dir, { recursive: true });
	const schedule = async (file, entries) => {
		const path = join(bots, file);
		const body = (await readFile(path, "utf8")).replace(
			"schedule: []",
			`schedule:\n${entries.map((e) => `  - ${e}`).join("\n")}`,
		);
		await writeFile(path, body);
	};
	await schedule("analysis.md", [
		routine("nightly-qc", "Check last night's count matrix QC", { time: "02:00", project: a }),
		routine("preprint-scan", "Look for new preprints like ours", { time: "02:00", project: a }),
		routine("batch-b", "Re-run batch B normalisation", { time: "02:00", project: b }),
	]);
	await schedule("review.md", [
		routine("hourly-check", "Check the QC log", {
			frequency: "hourly",
			everyHours: 1,
			time: "00:30",
			project: a,
		}),
	]);
}

/** Decision service: the preprint scan scores 0.10 (below the threshold); everything else is confident. */
function decide(request) {
	const answers = confidentAnswers(request.body.questions);
	if (request.body.state.routine === "preprint-scan")
		answers.worth = { type: "score", score: 0.1, confidence: 0.95 };
	return answers;
}

async function night() {
	const host = await botModeHost({ editBots: nightBots, decision: decide, userBots: { mine: MINE } });
	hosts.push(host);
	const { backend, agentDir, root, faux } = host;
	const background = createBackgroundJobsService({ agentDir, clock: () => new Date() });
	// Background jobs on for project A and the daily space (channel work); left off for project B.
	for (const dir of ["project-a", "daily"]) await background.setEnabled(join(root, dir), true);
	const clock = { now: at("2026-11-30T23:00:00") };
	const disposables = [];
	const service = new DispatchService({
		agentDir,
		now: () => clock.now,
		timezone: TZ,
		host: createHostDispatchHost({
			agentDir,
			bots: backend.bots,
			runner: {
				nativeChildren: () => undefined,
				getModelRuntime: () => backend.getModelRuntime(),
				getSubagentModel: (name) => backend.modelSettings.getSubagentModel(name),
				traces: backend.traces,
			},
			trustDecision: (dir) => backend.projectTrust.store.get(dir),
			dailyDir: join(root, "daily"),
			screen: createRoutineScreen(backend.decisionModel),
		}),
		routineBots: () => routineBots(backend.bots),
		handoffs: backend.bots.handoffs,
	});
	disposables.push(() => service.stop());
	hosts.push({ dispose: async () => Promise.all(disposables.map((d) => d())) });
	/** Resolves on the first logged row of this kind for this bot (and routine); subscribe before triggering. */
	const settled = (kind, botId, routineName) =>
		new Promise((resolve) => {
			const off = service.onEvent((event) => {
				if (event.kind !== kind || event.botId !== botId) return;
				if (routineName && event.routineName !== routineName) return;
				off();
				resolve(event);
			});
		});
	return { host, service, clock, faux, settled };
}

const report = (verdict, summary) =>
	call("handoff_report", {
		verdict,
		summary,
		evidence: [{ kind: "check", tool: "qc", item: "1", outcome: verdict, label: "QC log line 1" }],
		...(verdict === "issue"
			? {
					findings: [
						{
							summary: "Duplication rate 41% in S3",
							evidence: [{ kind: "check", tool: "qc", item: "3", outcome: "failed" }],
						},
					],
				}
			: {}),
	});

it("logs one unattended night and puts what waits for the user first in the morning catch-up", async () => {
	const { service, clock, faux, settled } = await night();
	await service.start(); // 23:00: first sight of each routine sets its cursor; nothing runs.
	expect((await service.listEvents({})).events).toEqual([]);

	clock.now = at("2026-12-01T02:01:00"); // woke up: three routines due at 02:00, the hourly one missed 3 times
	faux.setResponses([report("pass", "QC passed for all 6 samples"), say("done")]);
	const decided = [settled("completed", "analysis"), settled("skipped", "analysis", "batch-b")];
	await service.clock.check();
	await Promise.all(decided);

	clock.now = at("2026-12-01T02:30:00"); // a host-signed channel message asks the review bot to recheck
	faux.setResponses([report("issue", "Duplication rate is abnormal"), say("done")]);
	const reviewDone = settled("completed", "review");
	await service.post("lab", "@review Recheck the nightly QC table");
	await reviewDone;

	clock.now = at("2026-12-01T03:00:00"); // a channel message wakes an unconfirmed user bot: it waits
	const waiting = settled("awaiting-confirmation", "mine");
	await service.post("lab", "@mine summarise the night");
	await waiting;

	clock.now = at("2026-12-01T08:00:00");
	const catchUp = await service.catchUp();
	expect(catchUp.waiting.map((item) => [item.kind, item.botId])).toEqual([
		["awaiting-confirmation", "mine"],
		["issue", "review"],
	]);
	const happened = catchUp.happened.map(
		(item) => `${item.kind}:${item.botId}:${item.routineName ?? item.topic}`,
	);
	expect(happened.sort()).toEqual(
		[
			"completed:analysis:nightly-qc",
			"skipped:analysis:preprint-scan",
			"skipped:analysis:batch-b",
			"missed:review:hourly-check",
		].sort(),
	);
	const byRoutine = (name) => catchUp.happened.find((item) => item.routineName === name);
	expect(byRoutine("hourly-check")?.missedCount).toBe(3);
	expect(byRoutine("batch-b")?.reason).toMatch(/^background-off:/u);
	expect(byRoutine("nightly-qc")?.verdict).toBe("pass");
	expect(catchUp.waiting[1]).toMatchObject({ verdict: "issue", summary: "Duplication rate is abnormal" });

	// Screening scores and the threshold are in the log, for the run that went ahead and the one held back.
	const events = (await service.listEvents({ limit: 100 })).events.reverse();
	const started = events.find((e) => e.kind === "started" && e.routineName === "nightly-qc");
	const screened = events.find((e) => e.kind === "skipped" && e.routineName === "preprint-scan");
	expect(started?.decision).toEqual({ score: 0.9, threshold: ROUTINE_RUN_MIN_SCORE });
	expect(screened?.decision).toEqual({ score: 0.1, threshold: ROUTINE_RUN_MIN_SCORE });
	expect(screened?.reason).toMatch(
		/^screened-out: the decision model scored this run 0\.10, below the threshold/u,
	);
	for (const event of events) expect(event.at).toBeGreaterThanOrEqual(at("2026-12-01T02:01:00"));
	console.info(`[T673 rule 6] catch-up:\n${JSON.stringify(catchUp, null, 1).slice(0, 3000)}`);
	console.info(
		`[T673 rule 6] log: ${events.map((e) => `${new Date(e.at).toISOString()} ${e.kind} ${e.botId} ${e.routineName ?? e.triggerId}${e.decision ? ` score=${e.decision.score}/${e.decision.threshold}` : ""}`).join("\n")}`,
	);
});
