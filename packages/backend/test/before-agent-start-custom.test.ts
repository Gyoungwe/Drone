import { afterEach, describe, expect, it, vi } from "vitest";
import { ACADEMIC_ANSWER_CONTRACT, QUICK_ANSWER_CONTRACT } from "../../shared/src/harness";
import { dispatchSuggestionExtension } from "../src/decisions/bot-dispatch";
import { MemoryStore } from "../src/memory/store";
import { makeHarnessContextExtension } from "../src/session-engine/harness/context";
import { makeHarnessGuardExtension } from "../src/session-engine/harness/guards";
import { makeMemoryExtension } from "../src/session-engine/harness/memory";

// Pi 1.7.0 also fires before_agent_start for an idle pi.sendMessage(..., { triggerTurn: true }) run.
const custom = (systemPrompt = "base") => ({
	type: "before_agent_start",
	messageType: "custom",
	message: { role: "custom", customType: "plugin-wake", content: "wake", display: false, timestamp: 1 },
	systemPrompt,
});
const user = (prompt: string, systemPrompt = "base") => ({
	type: "before_agent_start",
	messageType: "user",
	prompt,
	systemPrompt,
});

type Result = { systemPrompt?: string; block?: boolean; messages?: { content?: unknown }[] } | undefined;
type Handler = (event: object, ctx?: object) => Result | Promise<Result>;
const load = (extension: unknown, pi: object) =>
	(extension as { factory: (api: object) => unknown }).factory(pi);

function fakePi() {
	const handlers = new Map<string, Handler>();
	const pi = {
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		registerTool: () => undefined,
		appendEntry: () => undefined,
		events: { emit: () => undefined },
	};
	return { handlers, pi };
}

const context = {
	sessionManager: { getSessionId: () => "session-1", getBranch: () => [] },
	isProjectTrusted: () => true,
	model: { id: "m", contextWindow: 128_000 },
};

const stores: MemoryStore[] = [];
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
});

describe("before_agent_start for a custom-message run", () => {
	it("harness context keeps the user's objective and answer mode but still adds its prompt layer", async () => {
		const { handlers, pi } = fakePi();
		await load(makeHarnessContextExtension(), pi);
		const first = await handlers.get("before_agent_start")?.(
			user("Review the literature on mechanism X"),
			context,
		);
		expect(first?.systemPrompt).toContain(ACADEMIC_ANSWER_CONTRACT.split("\n")[0]);
		const next = await handlers.get("before_agent_start")?.(custom(), context);
		expect(next?.systemPrompt).toContain(ACADEMIC_ANSWER_CONTRACT.split("\n")[0]);
		expect(next?.systemPrompt).not.toContain(QUICK_ANSWER_CONTRACT.split("\n")[0]);
		const checkpoint = await handlers.get("context")?.({ messages: [] }, context);
		expect(checkpoint?.messages?.at(-1)?.content).toContain("Review the literature on mechanism X");
	});

	it("the loop guard stays blocked: only a fresh user turn resets it", async () => {
		const { handlers, pi } = fakePi();
		await load(makeHarnessGuardExtension(), pi);
		const failure = { isError: true, toolName: "bash", input: { command: "x" }, content: "exit 1" };
		for (let streak = 0; streak < 2; streak++) {
			for (let i = 0; i < 3; i++) await handlers.get("tool_result")?.(failure, context);
			await handlers.get("context")?.({ messages: [] }, context);
		}
		const call = () => handlers.get("tool_call")?.({ toolName: "bash", input: failure.input }, context);
		expect(await call()).toMatchObject({ block: true });
		await handlers.get("before_agent_start")?.(custom(), context);
		expect(await call()).toMatchObject({ block: true });
		await handlers.get("before_agent_start")?.(user("Try another approach"), context);
		expect(await call()).toBeUndefined();
	});

	it("the dispatch suggestion is not asked for", async () => {
		const { handlers, pi } = fakePi();
		const suggest = vi.fn(async () => "SUGGESTION");
		(dispatchSuggestionExtension(suggest, "/p", () => "default") as unknown as (api: object) => void)(pi);
		expect(await handlers.get("before_agent_start")?.(custom(), context)).toBeUndefined();
		expect(suggest).not.toHaveBeenCalled();
	});

	it("memory records no prompt and reuses the block recalled for the user turn", async () => {
		const memory = new MemoryStore(":memory:");
		stores.push(memory);
		const { handlers, pi } = fakePi();
		load(makeMemoryExtension({ store: memory, projectId: "p1" }), pi);
		expect(await handlers.get("before_agent_start")?.(custom(), context)).toBeUndefined();
		expect(memory.status("p1").count).toBe(0);
		await handlers.get("tool_result")?.(
			{ toolCallId: "c1", toolName: "write", input: { path: "a.R" }, content: [], isError: false },
			{ ...context, sessionManager: { getSessionId: () => "older" } },
		);
		const recalled = await handlers.get("before_agent_start")?.(user("a.R"), context);
		expect(recalled?.systemPrompt).toMatch(/\[m:\d+\]/u);
		const count = memory.status("p1").count;
		const again = await handlers.get("before_agent_start")?.(custom("base2"), context);
		expect(again?.systemPrompt).toBe(recalled?.systemPrompt?.replace(/^base/u, "base2"));
		expect(memory.status("p1").count).toBe(count);
	});
});
