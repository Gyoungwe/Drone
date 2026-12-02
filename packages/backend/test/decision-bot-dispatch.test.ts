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

type StartHandler = (event: { messageType: "user"; prompt: string }) => Promise<unknown>;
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

const ALL_ROUTES = [
	"literature/literature-quick-check",
	"literature/literature-close-reading",
	"literature/literature-systematic-review",
	"knowledge/knowledge-search-check",
	"knowledge/knowledge-wiki-proposal",
	"knowledge/knowledge-explainer",
	"analysis/differential-expression",
	"review/result-review",
];
const literatureAsDraft = (agents: Awaited<ReturnType<typeof shipped>>) =>
	agents.map((agent) =>
		agent.bot?.id === "literature" ? { ...agent, bot: { ...agent.bot, state: "draft" as const } } : agent,
	);

it("T676: a drafted literature bot offers none of its playbooks", async () => {
	const routes = dispatchCandidates(literatureAsDraft(await shipped())).map((candidate) => candidate.route);
	expect(routes.filter((route) => route.startsWith("literature/"))).toEqual([]);
});

describe("main bot delegation landing", () => {
	it("offers only the shipped, ready bots' registered playbooks (drafts never)", async () => {
		const routes = dispatchCandidates(await shipped()).map((candidate) => candidate.route);
		expect(routes).toEqual(ALL_ROUTES); // T676: literature and knowledge, three playbooks each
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
		// All eight routes fit the egress cap (the last one would be cut first).
		for (const route of ["analysis/differential-expression: analysis bot.", "review/result-review"])
			expect(state.candidates).toContain(route);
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
		const handlers: StartHandler[] = [];
		const pi = { on: (_name: string, handler: StartHandler) => handlers.push(handler) };
		const register = (suggest: Parameters<typeof dispatchSuggestionExtension>[0]) => {
			handlers.length = 0;
			(dispatchSuggestionExtension(suggest, "/p", () => "default") as unknown as (api: typeof pi) => void)(
				pi,
			);
			return handlers[0];
		};
		const shown = await register(async () => "SUGGESTION")?.({ messageType: "user", prompt: "x" });
		expect(shown).toEqual({
			message: { customType: DISPATCH_SUGGESTION_TYPE, content: "SUGGESTION", display: false },
		});
		const failed = await register(async () => {
			throw new Error("boom");
		})?.({ messageType: "user", prompt: "x" });
		expect(failed).toBeUndefined();
	});
});
