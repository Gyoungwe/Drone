import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_DECISION_POINTS } from "@drone/shared";
import { afterEach, describe, expect, it } from "vitest";
import { pickLatestJevModel } from "../src/decisions/client";
import { createDecisionPoint } from "../src/decisions/decision-point";
import {
	confidentAnswers,
	enabledDecisionPoint,
	type FakeReply,
	type FakeRequest,
	startFakeDecisionService,
	TEST_KEY,
} from "./decision-fake-server";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	await Promise.all(closers.splice(0).map((close) => close()));
});

async function service(reply: (request: FakeRequest) => FakeReply) {
	const fake = await startFakeDecisionService(reply);
	closers.push(fake.close);
	return fake;
}

async function createDelayedPoint(prefix: string) {
	let markStarted: (() => void) | undefined;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	let finish: ((reply: Response) => void) | undefined;
	const delayedFetch: typeof fetch = async () => {
		markStarted?.();
		return new Promise<Response>((resolve) => {
			finish = resolve;
		});
	};
	const agentDir = mkdtempSync(join(tmpdir(), prefix));
	const point = createDecisionPoint({
		agentDir: () => agentDir,
		baseUrl: "http://127.0.0.1:9999/v1/",
		fetch: delayedFetch,
	});
	await point.saveSettings({ enabled: true });
	await point.setApiKey(TEST_KEY);
	const respond = (body: unknown) =>
		finish?.(
			new Response(JSON.stringify(body), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
	return { point, started, respond };
}

describe("pickLatestJevModel", () => {
	it("prefers numeric semver over preview/prerelease/alias and handles case variants", () => {
		expect(
			pickLatestJevModel({
				data: [{ id: "jev-2.0.0" }, { id: "jev-preview" }, { id: "JEV-latest" }, { id: "jev-" }],
			}),
		).toBe("jev-2.0.0");
		expect(
			pickLatestJevModel({
				data: [{ id: "jev-1.14.0-beta" }, { id: "jev-1.14.0" }, { id: "jev-1.13.9" }],
			}),
		).toBe("jev-1.14.0");
		expect(pickLatestJevModel({ models: [{ model: "JEV-1.15.0" }, { model: "jev-1.14.9" }] })).toBe(
			"JEV-1.15.0",
		);
		expect(pickLatestJevModel({ data: [{ id: "gpt-5" }, { id: "jev-" }] })).toBeUndefined();
	});
});

describe("probeDecisionModel security & error mapping", () => {
	it.each([401, 403])("does not fall back to /systemone on HTTP %s from /models", async (status) => {
		const fake = await service((req) =>
			req.method === "GET"
				? { status, text: "unauthorized" }
				: { json: { model: "jev-1.14.0", answers: confidentAnswers(req.body.questions) } },
		);
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		const res = await point.testConnection();
		expect(res).toMatchObject({ ok: false, enabled: true, reason: "http-error" });
		expect(fake.requests).toHaveLength(1);
		expect(fake.requests[0]).toMatchObject({ method: "GET", path: "/v1/models" });
	});

	it("does not follow 3xx redirects on GET /models", async () => {
		const elsewhere = await service(() => ({ json: { data: [{ id: "jev-1.14.0" }] } }));
		const port = new URL(elsewhere.baseUrl).port;
		const fake = await service(() => ({
			status: 302,
			text: "",
			location: `http://127.0.0.1:${port}/v1/models`,
		}));
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		const res = await point.testConnection();
		expect(res).toMatchObject({ ok: false, reason: "network" });
		expect(elsewhere.requests).toHaveLength(0);
	});

	it("marks non-object HTTP 200 JSON from /models as malformed", async () => {
		const fake = await service(() => ({ json: "ok" }));
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		expect(await point.testConnection()).toMatchObject({ ok: false, reason: "malformed" });
	});
});

describe("testConnection concurrency", () => {
	it("does not resurrect resolvedModel and preserves points when clearApiKey runs while testConnection is in flight", async () => {
		const { point, started, respond } = await createDelayedPoint("drone-decisions-race-");
		const customPoints = { catalogClassify: false, turnRouting: true, routineScreening: false };
		await point.saveSettings({ enabled: true, points: customPoints });
		const probePromise = point.testConnection();
		await started;
		await point.clearApiKey();
		respond({ data: [{ id: "jev-1.14.0" }] });
		const res = await probePromise;
		expect(res.model).toBeUndefined();
		expect(await point.getSettings()).toEqual({ enabled: true, points: customPoints, apiKeySet: false });
	});

	it("preserves concurrent saveSettings toggle and points while testConnection is in flight", async () => {
		const { point, started, respond } = await createDelayedPoint("drone-decisions-toggle-");
		const probePromise = point.testConnection();
		await started;
		await point.saveSettings({ enabled: false });
		respond({ data: [{ id: "jev-1.14.3" }] });
		const res = await probePromise;
		expect(res).toMatchObject({ ok: true, enabled: false, model: "jev-1.14.3" });
		expect(await point.getSettings()).toEqual({
			enabled: false,
			points: DEFAULT_DECISION_POINTS,
			apiKeySet: true,
			resolvedModel: "jev-1.14.3",
		});
	});
});
