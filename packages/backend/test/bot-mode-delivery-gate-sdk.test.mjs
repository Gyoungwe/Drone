import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BRIEF, botModeHost, call, say, text, users } from "./fixtures/bot-mode-host.mjs";

// T673 scenario 9 (the delivery gate, whole line, real SDK, main session in full access). An analysis
// result that was never reviewed is refused; after a review with an issue it is still refused; fixed and
// reviewed again it is delivered; changed after that it is refused; put back byte for byte it is
// delivered again; and once the passing review record is edited outside Drone it is refused because the
// record cannot be verified.

const hosts = [];
afterEach(async () => {
	for (const host of hosts.splice(0)) await host.dispose();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const HEAD = "gene\tlog2_fold_change\tp_value\tadjusted_p_value\n";
const BAD = `${HEAD}G1\t1.2\t0.001\t\n`;
const GOOD = `${HEAD}G1\t1.2\t0.001\t0.01\n`;
const CHANGED = `${HEAD}G1\t9.9\t0.001\t0.01\n`;

function review(state, verdict) {
	const findings =
		verdict === "issue" ? [{ summary: "adjusted p-value empty", evidence: [state.evidence(2)] }] : [];
	return [
		() =>
			call("subagent", {
				agent: "review",
				task: "Review the DE table",
				brief: BRIEF,
				review_files: [state.file],
			}),
		() =>
			call("handoff_report", {
				verdict,
				summary: `review: ${verdict}`,
				evidence: [state.evidence()],
				findings,
			}),
		say("review finished"),
	];
}

/** Breaks the signature of every passing review record with plain file operations, like a shell outside Drone. */
function tamper(agentDir) {
	const dir = join(agentDir, "drone", "bot-handoffs");
	for (const name of readdirSync(dir)) {
		const record = JSON.parse(readFileSync(join(dir, name), "utf8"));
		if (record.toBotId !== "review" || record.report?.verdict !== "pass") continue;
		record.report.summary = `${record.report.summary} (edited)`;
		writeFileSync(join(dir, name), JSON.stringify(record));
	}
}

function script(state, agentDir) {
	const deliver = () => call("deliver_files", { files: [{ path: state.file }] });
	const write = (content) => () => call("write", { path: state.file, content });
	return [
		call("subagent", { agent: "analysis", task: "Run differential expression", brief: BRIEF }),
		(context) => {
			state.file = join(/nowhere else: (.+)\n/u.exec(users(context)[0])?.[1] ?? "", "de.tsv");
			return call("write", { path: state.file, content: BAD });
		},
		() => call("handoff_report", { verdict: "pass", summary: "done", evidence: [state.evidence()] }),
		say("analysis finished"),
		deliver, // 1: never reviewed
		...review(state, "issue"),
		deliver, // 2: the review found an issue
		write(GOOD),
		...review(state, "pass"),
		deliver, // 3: delivered
		write(CHANGED),
		deliver, // 4: changed after the review
		write(GOOD),
		deliver, // 5: same bytes as reviewed again
		() => {
			tamper(agentDir);
			return deliver();
		}, // 6: review record edited outside Drone
		say("main done"),
	];
}

it("refuses unreviewed, issue-found, changed and unverifiable deliveries and delivers the reviewed file", async () => {
	const host = await botModeHost();
	hosts.push(host);
	const state = { file: "" };
	state.evidence = (row) => ({
		kind: "file",
		path: state.file,
		label: "result table",
		...(row ? { row } : {}),
	});
	await host.turn("Analyse, review and deliver", script(state, host.agentDir));
	const deliveries = host.results("deliver_files");
	expect(deliveries.map((m) => m.isError)).toEqual([true, true, false, true, false, true]);
	const [unreviewed, issue, delivered, changed, again, tampered] = deliveries.map(text);
	expect(delivered).toBe("Delivered 1 file(s) to the user: de.tsv");
	expect(unreviewed).toContain("no review record: the review bot has not reviewed this file");
	expect(issue).toContain("the review found issues with this file");
	expect(deliveries[2].details.files[0]).toMatchObject({ path: state.file });
	expect(changed).toContain("de.tsv: the file was changed after it was reviewed");
	expect(again).toBe("Delivered 1 file(s) to the user: de.tsv");
	expect(tampered).toContain("the review record cannot be verified (it may have been changed outside Drone)");
	const { handoffs } = await host.backend.bots.handoffs.list({ botId: "review", limit: 5 });
	expect(handoffs.map((record) => [record.report?.verdict, record.signatureValid])).toEqual([
		["pass", false],
		["issue", true],
	]);
	console.info(
		`[T673 scenario 9] deliveries:\n${deliveries.map((m, i) => `${i + 1}. isError=${m.isError} ${text(m).slice(0, 700)}`).join("\n")}`,
	);
});
