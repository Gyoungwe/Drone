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
import { createToolRiskReview } from "../src/decisions/tool-risk";
import {
	type ChildGateDeps,
	createChildRiskReview,
	makeChildPermissionGate,
} from "../src/tools/subagent/child-gate";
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

/** A child gate over fresh directories; confirm says no and every prompt is captured. */
function childGate(deps: ChildGateDeps) {
	const agentDir = mkdtempSync(join(tmpdir(), "drone-child-risk-"));
	const cwd = mkdtempSync(join(tmpdir(), "drone-child-risk-project-"));
	const prompts: string[] = [];
	const confirm = async (title: string, message: string) => {
		prompts.push(`${title}\n${message}`);
		return false;
	};
	const { gate } = makeChildPermissionGate(deps, agentDir, { cwd, parentSessionId: "parent" }, confirm);
	if (typeof gate === "function" || !("factory" in gate)) throw new Error("expected inline extension");
	const handlers: Handler[] = [];
	gate.factory({
		on: (event: string, h: Handler) => {
			if (event === "tool_call") handlers.push(h);
		},
	} as unknown as ExtensionAPI);
	const ctx = { cwd, ui: { confirm: async () => false } } as unknown as ExtensionContext;
	const call = (toolName: string, input: Record<string, unknown>) =>
		handlers[0]({ type: "tool_call", toolCallId: "tc", toolName, input } as ToolCallEvent, ctx);
	return { call, prompts, cwd };
}

/** Allowed and asked bash, path tools inside and outside the project, ssh and a custom tool. */
const CALLS = (cwd: string): [string, Record<string, unknown>][] => [
	["bash", { command: "npm test" }],
	["bash", { command: "make clean" }],
	["bash", { command: "rm -rf /srv/build" }],
	["bash", { command: "git push origin main" }],
	["read", { path: join(cwd, "a.txt") }],
	["write", { path: "/etc/x.conf" }],
	["ssh", { host: "lab", command: "rm -rf /data" }],
	["todo", { items: [] }],
];

async function outcomes(deps: ChildGateDeps) {
	const { call, prompts, cwd } = childGate(deps);
	const results: unknown[] = [];
	for (const [tool, input] of CALLS(cwd)) {
		const before = prompts.length;
		results.push([tool, (await call(tool, input))?.block ?? false, prompts.length - before]);
	}
	return results;
}

async function riskyService() {
	const service = await startFakeDecisionService((r: FakeRequest) => ({
		json: { answers: confidentAnswers(r.body.questions, ["deletesFiles"]) },
	}));
	closers.push(service.close);
	return service;
}

describe("risk review in a subagent child's permission gate", () => {
	it("with the feature off the child gate matches base call by call and sends nothing", async () => {
		const service = await riskyService();
		const off = await enabledDecisionPoint(service.baseUrl);
		await off.point.saveSettings({ ...(await off.point.getSettings()), enabled: false });
		const keyless = await enabledDecisionPoint(service.baseUrl, { key: false });
		const base = await outcomes({});
		const parentMode = (): PermissionMode => "default";
		for (const point of [off.point, keyless.point])
			expect(
				await outcomes({ reviewChildRisk: createChildRiskReview(createToolRiskReview(point), parentMode) }),
			).toEqual(base);
		expect(service.requests).toHaveLength(0);
		expect(base).toContainEqual(["bash", false, 0]);
		expect(base).toContainEqual(["bash", true, 1]);
	});

	it("with the feature on, a bash the rules allow is tightened to a question", async () => {
		const service = await riskyService();
		const { point } = await enabledDecisionPoint(service.baseUrl);
		const { call, prompts } = childGate({
			reviewChildRisk: createChildRiskReview(createToolRiskReview(point), () => "default"),
		});
		await expect(call("bash", { command: "make clean" })).resolves.toMatchObject({ block: true });
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("Decision model: may delete or overwrite files (0.97).");
		expect(service.requests.map((r) => r.body.state)).toEqual([{ toolName: "bash", command: "make clean" }]);
	});

	it("never consults the model while the parent session is in full access", async () => {
		const service = await riskyService();
		const { point } = await enabledDecisionPoint(service.baseUrl);
		const modes: string[] = [];
		const review = createChildRiskReview(createToolRiskReview(point), (id) => {
			modes.push(id);
			return "fullAccess";
		});
		const base = await outcomes({});
		expect(await outcomes({ reviewChildRisk: review })).toEqual(base);
		expect(service.requests).toHaveLength(0);
		expect(new Set(modes)).toEqual(new Set(["parent"]));
	});
});
