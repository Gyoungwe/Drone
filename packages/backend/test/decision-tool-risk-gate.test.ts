import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionMode } from "@drone/shared";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createToolRiskReview, type ToolRiskReview } from "../src/decisions/tool-risk";
import { makePermissionGateExtensions } from "../src/permissions/extension";
import { addAllowedPattern } from "../src/project/workspace-store";
import {
	confidentAnswers,
	enabledDecisionPoint,
	type FakeRequest,
	startFakeDecisionService,
} from "./decision-fake-server";

type Handler = ExtensionHandler<ToolCallEvent, ToolCallEventResult>;

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	await Promise.all(closers.splice(0).map((close) => close()));
});

/** Gate over a fresh agent dir; confirm always says no and every prompt is captured. */
function gate(reviewRisk?: ToolRiskReview, mode: PermissionMode = "default") {
	const agentDir = mkdtempSync(join(tmpdir(), "drone-risk-gate-"));
	const projectRoot = mkdtempSync(join(tmpdir(), "drone-risk-project-"));
	const prompts: { title: string; message: string }[] = [];
	const { gate: extension } = makePermissionGateExtensions(agentDir, {
		projectRoot,
		confirm: async (title, message) => {
			prompts.push({ title, message });
			return false;
		},
		getMode: () => mode,
		reviewRisk,
	});
	if (typeof extension === "function" || !("factory" in extension))
		throw new Error("expected inline extension");
	let handler: Handler | undefined;
	extension.factory({
		on: (event: string, h: Handler) => {
			if (event === "tool_call") handler = h;
		},
	} as unknown as ExtensionAPI);
	const ctx = { cwd: projectRoot, ui: { confirm: async () => false } } as unknown as ExtensionContext;
	const call = (toolName: string, input: Record<string, unknown>) => {
		if (!handler) throw new Error("tool_call handler missing");
		return handler({ type: "tool_call", toolCallId: "tc", toolName, input } as ToolCallEvent, ctx);
	};
	return { call, prompts, projectRoot, agentDir };
}

/** Representative calls: allowed and asked bash, path tools inside and outside, custom tools. */
function representativeCalls(projectRoot: string): [string, Record<string, unknown>][] {
	return [
		["bash", { command: "npm test" }],
		["bash", { command: "ls -la" }],
		["bash", { command: "rm -rf /srv/build" }],
		["bash", { command: "git push origin main" }],
		["bash", { command: "cat ~/.pi/agent/auth.json" }],
		["bash", { command: "echo hi && sudo reboot" }],
		["read", { path: join(projectRoot, "a.txt") }],
		["read", { path: "/etc/hosts" }],
		["edit", { path: join(projectRoot, "a.txt") }],
		["write", { path: "/etc/x.conf" }],
		["ssh", { host: "lab", command: "rm -rf /data" }],
		["todo", { items: [] }],
	];
}

async function decisionsFor(reviewRisk: ToolRiskReview | undefined, mode: PermissionMode = "default") {
	const { call, prompts, projectRoot } = gate(reviewRisk, mode);
	const results: unknown[] = [];
	for (const [tool, input] of representativeCalls(projectRoot)) {
		const prompted = prompts.length;
		results.push([tool, (await call(tool, input))?.block ?? false, prompts.length - prompted]);
	}
	return { results, prompts: prompts.map((p) => p.message) };
}

async function fake(yes: readonly string[] = []) {
	const service = await startFakeDecisionService((r: FakeRequest) => ({
		json: { answers: confidentAnswers(r.body.questions, yes) },
	}));
	closers.push(service.close);
	return service;
}

describe("tool risk landing in the permission gate", () => {
	it("matches the base gate call by call when the feature is off or has no key", async () => {
		const base = await decisionsFor(undefined);
		const service = await fake(["deletesFiles"]);
		const off = await enabledDecisionPoint(service.baseUrl);
		await off.point.saveSettings({ ...(await off.point.getSettings()), enabled: false });
		const keyless = await enabledDecisionPoint(service.baseUrl, { key: false });
		expect(await decisionsFor(createToolRiskReview(off.point))).toEqual(base);
		expect(await decisionsFor(createToolRiskReview(keyless.point))).toEqual(base);
		expect(service.requests).toHaveLength(0);
		expect(base.results).toContainEqual(["bash", false, 0]);
		expect(base.results).toContainEqual(["bash", true, 1]);
	});

	it("escalates an allowed command the model calls risky, and shows which question", async () => {
		const service = await fake(["deletesFiles", "irreversible"]);
		const { point } = await enabledDecisionPoint(service.baseUrl);
		const { call, prompts } = gate(createToolRiskReview(point));
		await expect(call("bash", { command: "make clean" })).resolves.toMatchObject({ block: true });
		expect(prompts).toHaveLength(1);
		expect(prompts[0].message).toBe(
			"Decision model: may delete or overwrite files (0.97); may be hard to undo (0.97).\n\nmake clean",
		);
		expect(service.requests[0].body.state).toEqual({ toolName: "bash", command: "make clean" });
	});

	it("keeps the rule's allow when the model sees no risk", async () => {
		const service = await fake();
		const { point } = await enabledDecisionPoint(service.baseUrl);
		const { call, prompts } = gate(createToolRiskReview(point));
		await expect(call("bash", { command: "npm test" })).resolves.toBeUndefined();
		expect(prompts).toHaveLength(0);
		expect(service.requests).toHaveLength(1);
	});

	it("still asks when the rules ask, whatever the model says", async () => {
		const service = await fake();
		const { point } = await enabledDecisionPoint(service.baseUrl);
		const review = createToolRiskReview(point);
		const enabled = await decisionsFor(review);
		const base = await decisionsFor(undefined);
		for (const [index, [tool, blocked, asked]] of (base.results as [string, boolean, number][]).entries())
			if (asked) expect(enabled.results[index]).toEqual([tool, blocked, asked]);
		const { call, prompts } = gate(review);
		await expect(call("bash", { command: "git push origin main" })).resolves.toMatchObject({ block: true });
		expect(prompts).toEqual([{ title: "bash: git push*", message: "git push origin main" }]);
		// Only bash calls the rules allowed reached the model; asked ones never did.
		expect(service.requests.map((r) => r.body.state.command)).toEqual(["npm test", "ls -la"]);
	});

	it("never consults the model in full access mode", async () => {
		const service = await fake(["deletesFiles"]);
		const { point } = await enabledDecisionPoint(service.baseUrl);
		const { results, prompts } = await decisionsFor(createToolRiskReview(point), "fullAccess");
		expect(service.requests).toHaveLength(0);
		expect(prompts).toHaveLength(0);
		expect(results.every((r) => (r as unknown[])[1] === false)).toBe(true);
	});

	it("asks when the decision point itself throws", async () => {
		const review = createToolRiskReview({ decide: () => Promise.reject(new Error("disk full")) });
		const { call, prompts } = gate(review);
		await expect(call("bash", { command: "npm test" })).resolves.toMatchObject({ block: true });
		expect(prompts[0].message).toContain("check failed");
	});
});

describe("remembered answers to model escalations", () => {
	it("an always-allow on a model escalation cannot pre-approve what the rules ask about", async () => {
		const service = await fake(["deletesFiles"]);
		const { point } = await enabledDecisionPoint(service.baseUrl);
		const { call, prompts, projectRoot, agentDir } = gate(createToolRiskReview(point));
		await call("bash", { command: "rm build.log" });
		expect(prompts).toHaveLength(1);
		// What the session service persists when the user answers "always allow".
		addAllowedPattern(agentDir, projectRoot, prompts[0].title);
		await expect(call("bash", { command: "rm -rf /srv/build" })).resolves.toMatchObject({ block: true });
		expect(prompts).toHaveLength(2);
	});
});
