import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDecisionPoint } from "../src/decisions/decision-point";
import { decisionEgress } from "../src/decisions/egress";
import { DECISION_QUESTIONS, type DecisionQuestionId } from "../src/decisions/questions";
import { DEFAULT_DECISION_SETTINGS } from "../src/decisions/store";
import { createToolRiskReview } from "../src/decisions/tool-risk";
import {
	confidentAnswers,
	enabledDecisionPoint,
	type FakeReply,
	type FakeRequest,
	loopbackOnlyFetch,
	startFakeDecisionService,
	TEST_KEY,
} from "./decision-fake-server";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	await Promise.all(closers.splice(0).map((close) => close()));
});

async function service(reply: (request: FakeRequest) => FakeReply = (r) => ok(r)) {
	const fake = await startFakeDecisionService(reply);
	closers.push(fake.close);
	return fake;
}

const ok = (request: FakeRequest, yes: readonly string[] = [], probability?: number): FakeReply => ({
	json: {
		answers: confidentAnswers(request.body.questions, yes, probability),
		usage: { input_tokens: 40, output_tokens: 4 },
	},
});

function readTrail(agentDir: string): unknown[] {
	return JSON.parse(readFileSync(join(agentDir, "decision-trail.json"), "utf8"));
}

describe("decision point transport (step 0 evidence)", () => {
	it("posts System One JSON to <baseUrl>/systemone with only bearer auth and content type", async () => {
		const fake = await service();
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		const decision = await point.decide({
			question: "tool-risk.v1",
			input: { toolName: "bash", command: "ls" },
		});
		expect(decision).toMatchObject({ source: "model", verdicts: { deletesFiles: { value: false } } });
		expect(fake.requests).toHaveLength(1);
		const [request] = fake.requests;
		expect(request.path).toBe("/v1/systemone");
		expect(request.headers.authorization).toBe(`Bearer ${TEST_KEY}`);
		expect(request.headers["content-type"]).toBe("application/json");
		expect(Object.keys(request.body).sort()).toEqual(["model", "questions", "state"]);
		expect(request.body.model).toBe("jev-test");
		expect(request.body.state).toEqual({ toolName: "bash", command: "ls" });
		expect(request.body.questions.deletesFiles.type).toBe("noul");
	});

	it("follows a changed address without code changes", async () => {
		const first = await service();
		const second = await service();
		const { point } = await enabledDecisionPoint(first.baseUrl);
		await point.decide({ question: "tool-risk.v1", input: { toolName: "bash", command: "ls" } });
		await point.saveSettings({ ...(await point.getSettings()), baseUrl: second.baseUrl });
		await point.setApiKey(TEST_KEY);
		await point.decide({ question: "tool-risk.v1", input: { toolName: "bash", command: "ls" } });
		expect(first.requests).toHaveLength(1);
		expect(second.requests).toHaveLength(1);
	});
});

const SECRET_FILE = "FILE-CONTENT-7f3a: patient_id,genotype";
const SAMPLE_DATA = "SAMPLE-DATA-91bc ACGTACGT";
const MEMORY_BODY = "MEMORY-BODY-55de the user's private note";
const LONG = `LONG-${"x".repeat(5000)}-TAIL`;

function hostileInput(declared: readonly string[]): Record<string, unknown> {
	const input: Record<string, unknown> = {
		fileContent: SECRET_FILE,
		sampleData: SAMPLE_DATA,
		memoryBody: MEMORY_BODY,
		body: MEMORY_BODY,
		content: { text: SECRET_FILE },
		extra: "UNDECLARED-FIELD",
	};
	for (const field of declared) input[field] = LONG;
	return input;
}

describe("egress whitelist", () => {
	const ids = Object.keys(DECISION_QUESTIONS) as DecisionQuestionId[];

	it.each(ids)("%s sends only declared fields, cut to their limits, and counts the rest", async (id) => {
		const fake = await service();
		const { agentDir, point } = await enabledDecisionPoint(fake.baseUrl);
		const declared = Object.keys(DECISION_QUESTIONS[id].egress);
		const input = hostileInput(declared);
		const preview = decisionEgress(id, input);
		await point.decide({ question: id, input });

		const [request] = fake.requests;
		for (const secret of [SECRET_FILE, SAMPLE_DATA, MEMORY_BODY, "UNDECLARED-FIELD", "-TAIL"])
			expect(request.raw).not.toContain(secret);
		expect(Object.keys(request.body.state).sort()).toEqual([...declared].sort());
		for (const field of declared)
			expect(request.body.state[field]).toHaveLength(DECISION_QUESTIONS[id].egress[field]);
		expect(request.body.state).toEqual(preview.context.state);
		expect(preview.dropped).toEqual(["fileContent", "sampleData", "memoryBody", "body", "content", "extra"]);

		const trail = readTrail(agentDir);
		expect(trail).toEqual([
			expect.objectContaining({ question: id, dropped: 6, truncated: declared.length }),
		]);
		const stored = JSON.stringify(trail);
		for (const text of [SECRET_FILE, SAMPLE_DATA, MEMORY_BODY, "xxxxxxxxxx", "UNDECLARED-FIELD"])
			expect(stored).not.toContain(text);
		expect(trail[0]).toMatchObject({ sent: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
	});

	it("drops a declared field that is not text", () => {
		const egress = decisionEgress("tool-risk.v1", { toolName: "bash", command: { argv: ["rm"] } });
		expect(egress.context.state).toEqual({ toolName: "bash" });
		expect(egress.dropped).toEqual(["command"]);
	});
});

const ASK = { toolName: "bash", command: "make clean" };

describe("failures fall back to the deterministic answer", () => {
	async function expectFallback(
		point: Awaited<ReturnType<typeof enabledDecisionPoint>>["point"],
		reason: string,
	) {
		const decision = await point.decide({ question: "tool-risk.v1", input: ASK });
		expect(decision).toMatchObject({ source: "fallback", reason });
		expect(Object.values(decision.verdicts).every((answer) => answer.value === true)).toBe(true);
		const review = await createToolRiskReview(point)("bash", { command: ASK.command });
		return review;
	}

	it("no key: falls back, recorded, and the gate keeps the rule's decision", async () => {
		const fake = await service();
		const { agentDir, point } = await enabledDecisionPoint(fake.baseUrl, { key: false });
		expect(await expectFallback(point, "no-key")).toBeUndefined();
		expect(fake.requests).toHaveLength(0);
		expect(readTrail(agentDir)[0]).toMatchObject({ source: "fallback", reason: "no-key" });
	});

	it("feature off: falls back without any request and keeps the rule's decision", async () => {
		const fake = await service();
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		await point.saveSettings({ ...(await point.getSettings()), enabled: false });
		expect(await expectFallback(point, "disabled")).toBeUndefined();
		expect(fake.requests).toHaveLength(0);
	});

	const failures: [string, string, (r: FakeRequest) => FakeReply][] = [
		["server error", "http-error", () => ({ status: 500, text: "boom" })],
		["malformed answers", "malformed", () => ({ json: { answers: { deletesFiles: { type: "choice" } } } })],
		["low confidence", "low-confidence", (r) => ok(r, [], 0.6)],
		["probability outside 0..1", "malformed", (r) => ok(r, [], -3)],
		["HTML instead of JSON", "malformed", () => ({ text: "<html>ok</html>" })],
	];
	it.each(failures)("%s: falls back with reason %s and asks", async (_name, reason, reply) => {
		const fake = await service(reply);
		const { agentDir, point } = await enabledDecisionPoint(fake.baseUrl);
		expect(await expectFallback(point, reason)).toContain(`unavailable (${reason})`);
		expect(readTrail(agentDir)[0]).toMatchObject({ source: "fallback", reason });
	});

	it("refused connection: falls back with reason network and asks", async () => {
		const fake = await service();
		await fake.close();
		const { agentDir, point } = await enabledDecisionPoint(fake.baseUrl);
		expect(await expectFallback(point, "network")).toContain("unavailable (network)");
		expect(readTrail(agentDir)[0]).toMatchObject({ reason: "network" });
	});

	it("hanging service: gives up after the timeout and asks", async () => {
		const fake = await service(() => "hang");
		const { agentDir, point } = await enabledDecisionPoint(fake.baseUrl, { timeoutMs: 200 });
		const started = Date.now();
		expect(await expectFallback(point, "timeout")).toContain("unavailable (timeout)");
		expect(Date.now() - started).toBeLessThan(2 * 200 + 1000);
		expect(readTrail(agentDir)[0]).toMatchObject({ reason: "timeout" });
	});

	it("default timeout is 1500 ms and bounds a hanging call", async () => {
		expect(DEFAULT_DECISION_SETTINGS.timeoutMs).toBe(1500);
		const fake = await service(() => "hang");
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		const started = Date.now();
		await expect(point.decide({ question: "tool-risk.v1", input: ASK })).resolves.toMatchObject({
			reason: "timeout",
		});
		const elapsed = Date.now() - started;
		expect(elapsed).toBeGreaterThanOrEqual(1400);
		expect(elapsed).toBeLessThan(2500);
	});
});

describe("settings and key", () => {
	it("reports only whether a key is set, and the key appears in no result, trail or log", async () => {
		const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "info"), vi.spyOn(console, "warn")];
		const fake = await service(() => ({ status: 500, text: "boom" }));
		const { agentDir, point } = await enabledDecisionPoint(fake.baseUrl, { key: false });
		expect((await point.getSettings()).apiKeySet).toBe(false);
		const results: unknown[] = [await point.setApiKey(` ${TEST_KEY} `), await point.getSettings()];
		results.push(await point.testConnection(), await point.decide({ question: "tool-risk.v1", input: ASK }));
		expect(results[1]).toEqual({
			enabled: true,
			baseUrl: fake.baseUrl,
			model: "jev-test",
			timeoutMs: 1500,
			apiKeySet: true,
		});
		expect(results[2]).toMatchObject({ ok: false, reason: "http-error" });
		expect(JSON.stringify(results)).not.toContain(TEST_KEY);
		expect(JSON.stringify(readTrail(agentDir))).not.toContain(TEST_KEY);
		for (const spy of logs) expect(JSON.stringify(spy.mock.calls)).not.toContain(TEST_KEY);
		expect(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"))).toEqual({
			"drone-decision-model": { type: "api_key", key: TEST_KEY, origin: new URL(fake.baseUrl).origin },
		});
		expect((await point.clearApiKey()).apiKeySet).toBe(false);
		for (const spy of logs) spy.mockRestore();
	});

	it("tests the connection even while the feature is off", async () => {
		const fake = await service();
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		await point.saveSettings({ ...(await point.getSettings()), enabled: false });
		expect(await point.testConnection()).toMatchObject({ ok: true });
		expect(fake.requests).toHaveLength(1);
	});

	it("keeps the trail within its limit", async () => {
		const fake = await service();
		const { agentDir, point } = await enabledDecisionPoint(fake.baseUrl);
		const { DECISION_TRAIL_LIMIT } = await import("../src/decisions/store");
		const path = join(agentDir, "decision-trail.json");
		const old = Array.from({ length: DECISION_TRAIL_LIMIT }, (_, i) => ({ t: String(i) }));
		await import("node:fs/promises").then((fs) => fs.writeFile(path, JSON.stringify(old)));
		await point.decide({ question: "tool-risk.v1", input: ASK });
		const trail = readTrail(agentDir) as { t: string }[];
		expect(trail).toHaveLength(DECISION_TRAIL_LIMIT);
		expect(trail[0].t).toBe("1");
	});
});

describe("review hardening", () => {
	const clockedPoint = async (baseUrl: string, clock: { now: number }) => {
		const agentDir = mkdtempSync(join(tmpdir(), "drone-decisions-"));
		const point = createDecisionPoint({
			agentDir: () => agentDir,
			fetch: loopbackOnlyFetch,
			now: () => clock.now,
		});
		await point.saveSettings({ enabled: true, baseUrl, model: "jev-test", timeoutMs: 200 });
		await point.setApiKey(TEST_KEY);
		return point;
	};

	it("pauses a service that keeps failing, then tries it again", async () => {
		const fake = await service(() => "hang");
		const clock = { now: 1_000 };
		const point = await clockedPoint(fake.baseUrl, clock);
		for (let i = 0; i < 3; i++) await point.decide({ question: "tool-risk.v1", input: ASK });
		const started = Date.now();
		const paused = await point.decide({ question: "tool-risk.v1", input: ASK });
		expect(paused).toMatchObject({ source: "fallback", reason: "timeout" });
		expect(Date.now() - started).toBeLessThan(150);
		expect(fake.requests).toHaveLength(3);
		clock.now += 30_001;
		await point.decide({ question: "tool-risk.v1", input: ASK });
		expect(fake.requests).toHaveLength(4);
	});

	it("a successful answer resets the failure count", async () => {
		const replies: FakeReply[] = [
			{ status: 500, text: "x" },
			{ status: 500, text: "x" },
		];
		const fake = await service((r) => replies.shift() ?? ok(r));
		const point = await clockedPoint(fake.baseUrl, { now: 0 });
		for (let i = 0; i < 3; i++) await point.decide({ question: "tool-risk.v1", input: ASK });
		replies.push({ status: 500, text: "x" }, { status: 500, text: "x" });
		for (let i = 0; i < 3; i++) await point.decide({ question: "tool-risk.v1", input: ASK });
		expect(fake.requests).toHaveLength(6);
	});

	it("does not follow a redirect to another address", async () => {
		const elsewhere = await service();
		const port = new URL(elsewhere.baseUrl).port;
		const fake = await service(() => ({
			status: 307,
			text: "",
			location: `http://127.0.0.1:${port}/v1/systemone`,
		}));
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		const decision = await point.decide({ question: "tool-risk.v1", input: ASK });
		expect(decision).toMatchObject({ source: "fallback" });
		expect(elsewhere.requests).toHaveLength(0);
	});

	it("sends the key only to the address it was saved for", async () => {
		const legit = await service();
		const other = await service();
		const { agentDir, point } = await enabledDecisionPoint(legit.baseUrl);
		const settings = { enabled: true, baseUrl: other.baseUrl, model: "jev-test", timeoutMs: 1500 };
		writeFileSync(join(agentDir, "decision-model.json"), JSON.stringify(settings));
		expect(await point.decide({ question: "tool-risk.v1", input: ASK })).toMatchObject({ reason: "no-key" });
		expect((await point.getSettings()).apiKeySet).toBe(false);
		expect(other.requests).toHaveLength(0);
		await point.setApiKey(TEST_KEY);
		await point.decide({ question: "tool-risk.v1", input: ASK });
		expect(other.requests).toHaveLength(1);
	});
});
