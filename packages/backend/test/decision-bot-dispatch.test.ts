import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createDispatchSuggestion,
	DISPATCH_SUGGESTION_TYPE,
	dispatchCandidates,
	dispatchSuggestionExtension,
} from "../src/decisions/bot-dispatch";
import { discoverAgents } from "../src/tools/subagent/agents";
import { answeringPoint, failingPoint, SEVEN_FAILURES, wire } from "./decision-landing-cases";
import { SHIPPED_BOTS } from "./fixtures/bundled-bots";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	await Promise.all(closers.splice(0).map((close) => close()));
});

const shipped = () => discoverAgents("/nowhere", { projectTrusted: false, bundled: SHIPPED_BOTS });
const ASK = {
	prompt: "Run differential expression on the registered counts",
	cwd: "/nowhere",
	mode: "default" as const,
};
const routeTo =
	(route: string, confidence = 0.82) =>
	() => ({ route: wire("choice", route, confidence) });

describe("main bot delegation landing", () => {
	it("offers only the shipped, ready bots' registered playbooks (drafts never)", async () => {
		const routes = dispatchCandidates(await shipped()).map((candidate) => candidate.route);
		expect(routes).toEqual(["analysis/differential-expression", "review/result-review"]);
	});

	it("suggests the chosen bot's playbook with its confidence, and dispatches nothing", async () => {
		const { point, fake } = await answeringPoint(routeTo("analysis/differential-expression"), closers);
		const discover = vi.fn(shipped);
		const suggest = createDispatchSuggestion({ point, discover });
		const text = await suggest(ASK);
		expect(text).toBe(
			"Decision model suggestion: hand this request to the analysis bot's differential-expression playbook (confidence 0.82). This is only a suggestion and nothing has been dispatched; decide yourself, and if you delegate, follow the main-delegate playbook.",
		);
		expect(fake.requests).toHaveLength(1);
		const state = fake.requests[0]?.body.state as Record<string, string>;
		expect(state.request).toBe(ASK.prompt);
		expect(state.candidates).toContain("analysis/differential-expression: analysis bot.");
		expect(state.candidates).not.toContain("literature");
	});

	it.each([
		["none", "none"],
		["a route that is not dispatchable now", "review/result-review"],
	])("suggests nothing when the model answers %s", async (_label, route) => {
		const { point } = await answeringPoint(routeTo(route), closers);
		const onlyAnalysis = async () =>
			(await shipped()).filter((agent) => agent.bot?.id !== "review" || route === "none");
		expect(await createDispatchSuggestion({ point, discover: onlyAnalysis })(ASK)).toBeUndefined();
	});

	it.each(SEVEN_FAILURES)("%s: no suggestion, as without the model", async (failure) => {
		const { point, fake } = await failingPoint(failure, closers);
		expect(await createDispatchSuggestion({ point, discover: shipped })(ASK)).toBeUndefined();
		if (failure === "disabled" || failure === "no-key") expect(fake.requests).toHaveLength(0);
	});

	it("full access asks nothing", async () => {
		const { point, fake } = await answeringPoint(routeTo("analysis/differential-expression"), closers);
		const suggest = createDispatchSuggestion({ point, discover: shipped });
		expect(await suggest({ ...ASK, mode: "fullAccess" })).toBeUndefined();
		expect(fake.requests).toHaveLength(0);
	});

	it("scrubs the request text before it leaves, the same way as commands", async () => {
		const { point, fake } = await answeringPoint(routeTo("none"), closers);
		const secret = "sk-live-ABCDEF0123456789abcdef";
		const prompt = `Run DE; the cluster token is ${secret}, header Authorization: Bearer abcdefgh12345678\n${"P001,AA,".repeat(80)}`;
		await createDispatchSuggestion({ point, discover: shipped })({ ...ASK, prompt });
		const raw = fake.requests[0]?.raw ?? "";
		expect(raw).not.toContain(secret);
		expect(raw).not.toContain("abcdefgh12345678");
		expect(raw).toContain("[REDACTED]");
		const state = fake.requests[0]?.body.state as Record<string, string>;
		expect(state.request?.length).toBeLessThanOrEqual(1000);
	});

	it("the extension only adds a hidden context message; a failing suggestion adds nothing", async () => {
		const handlers: ((event: { prompt: string }) => Promise<unknown>)[] = [];
		const pi = {
			on: (_name: string, handler: (event: { prompt: string }) => Promise<unknown>) => handlers.push(handler),
		};
		const register = (suggest: Parameters<typeof dispatchSuggestionExtension>[0]) => {
			handlers.length = 0;
			(dispatchSuggestionExtension(suggest, "/p", () => "default") as unknown as (api: typeof pi) => void)(
				pi,
			);
			return handlers[0];
		};
		const shown = await register(async () => "SUGGESTION")?.({ prompt: "x" });
		expect(shown).toEqual({
			message: { customType: DISPATCH_SUGGESTION_TYPE, content: "SUGGESTION", display: false },
		});
		const failed = await register(async () => {
			throw new Error("boom");
		})?.({ prompt: "x" });
		expect(failed).toBeUndefined();
	});
});
