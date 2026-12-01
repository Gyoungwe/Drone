import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, vi } from "vitest";
import { SessionEngine } from "../../src/session-engine/engine";
import { packageChildren } from "./helpers.mjs";
import { createWritableSession } from "./sdk-sessions.mjs";

const DELEGATE = "research_delegate_knowledge";
const toolTurn = (name, input) => fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });

/** Parent turns that open a knowledge turn and hand one assigned note to the evidence specialist. */
function delegationTurns(ctx) {
	return [
		toolTurn("research_prepare_knowledge", { query: "Orchid" }),
		toolTurn(DELEGATE, {
			role: "evidence",
			task: "Describe only the assigned Orchid method scope",
			source_paths: [ctx.sharedNote],
		}),
	];
}

export function delegationPrompt(ctx) {
	return ctx.writeSession.prompt("Ask the evidence curator to check the Orchid method scope.");
}

export function delegationResults(messages) {
	return messages.filter((message) => message.role === "toolResult" && message.toolName === DELEGATE);
}

/** Hold the specialist's first private model step; the provider ignores abort like a misbehaving one would. */
export async function blockDelegation(ctx) {
	const reply = Promise.withResolvers();
	ctx.modelReply = toolTurn("knowledge_submit", ctx.submission);
	ctx.modelGate = { reply };
	ctx.faux.setResponses([...delegationTurns(ctx), fauxAssistantMessage("Delegation stopped.")]);
	ctx.complete = vi.spyOn(ctx.modelRuntime, "completeSimple").mockImplementationOnce(() => reply.promise);
	const session = ctx.writeSession;
	const settled = trackLifecycle(ctx, delegationPrompt(ctx));
	await vi.waitFor(() => expect(ctx.complete).toHaveBeenCalledOnce());
	const [, request, options] = ctx.complete.mock.calls[0];
	expect(request.tools.map((tool) => tool.name)).toContain("knowledge_submit");
	expect(options.signal.aborted).toBe(false);
	expect(ctx.agentSlots.size, "the in-flight specialist holds a native agent slot").toBe(1);
	expect(await packageChildren(ctx.packageRoot)).toEqual(ctx.processes);
	return { signal: options.signal, settled, reply, session };
}

/** Release the late reply only after the host aborted the step; it must not complete the delegation. */
export async function finishRevokedDelegation(ctx, gate) {
	await vi.waitFor(() => expect(gate.signal.aborted).toBe(true));
	gate.reply.resolve(ctx.modelReply);
	const result = await gate.settled;
	expect(ctx.complete, "the late reply must not start a second model step").toHaveBeenCalledOnce();
	expect(
		delegationResults(gate.session.messages).filter((message) => !message.isError),
		"no completed delegation",
	).toEqual([]);
	await vi.waitFor(() => expect(ctx.agentSlots.size, "the agent slot was released").toBe(0));
	return result;
}

/** Hold one host capability result of a window operation until the test releases it. */
export async function blockCapability(ctx, name, invoke) {
	const hold = {
		name,
		started: Promise.withResolvers(),
		release: Promise.withResolvers(),
		signal: undefined,
	};
	ctx.capabilityHold = hold;
	const settled = trackLifecycle(ctx, invoke());
	await Promise.race([hold.started.promise, settled.then(() => expect.fail(`${name} was not held`))]);
	expect(hold.signal.aborted).toBe(false);
	return { hold, settled };
}

export async function finishCanceledCapability(gate) {
	await vi.waitFor(() => expect(gate.hold.signal.aborted).toBe(true));
	gate.hold.release.resolve();
	const result = await gate.settled;
	expect(result.status, "a canceled window operation must reject without its late result").toBe("rejected");
	expect(result.reason).toBeInstanceOf(Error);
	return result.reason;
}

export async function expectFreshDelegation(ctx) {
	ctx.faux.setResponses([
		...delegationTurns(ctx),
		toolTurn("knowledge_submit", ctx.submission),
		fauxAssistantMessage("Delegation finished."),
	]);
	const before = ctx.writeSession.messages.length;
	await delegationPrompt(ctx);
	const [result] = delegationResults(ctx.writeSession.messages.slice(before));
	expect(result?.isError, JSON.stringify(result)).toBe(false);
	expect(result.details).toMatchObject({ status: "completed", role: "evidence" });
	expect(ctx.agentSlots.size).toBe(0);
}

export async function closeWritableSession(ctx) {
	const session = ctx.writeSession;
	ctx.sessions.revoke(session.sessionId);
	await new SessionEngine().dispose(session);
	ctx.sessions.delete(session.sessionId);
	ctx.writeSession = undefined;
	await ctx.writeBootstrap.dispose();
	ctx.writeBootstrap = undefined;
}

export async function expectWorkersReleased(ctx) {
	expect(await packageChildren(ctx.packageRoot)).toEqual([]);
	for (const namespace of await readdir(ctx.leases))
		expect(await readdir(join(ctx.leases, namespace))).toEqual([]);
	expect(ctx.agentSlots.size, "all native agent slots were released").toBe(0);
}

export function disableKnowledge(ctx) {
	ctx.disabledSources.add("knowledge-artifact");
	const stopping = ctx.bridge.revoke("knowledge-artifact");
	trackLifecycle(ctx, stopping);
	return stopping;
}

export function trackLifecycle(ctx, pending) {
	const settled = Promise.allSettled([pending]).then(([result]) => result);
	ctx.lifecyclePending.push(settled);
	return settled;
}

export async function reenableKnowledge(ctx) {
	await closeWritableSession(ctx);
	ctx.disabledSources.delete("knowledge-artifact");
	ctx.binding = await ctx.bridge.bind("knowledge-artifact", ctx.window);
	ctx.application = ctx.bridge.selectSession(ctx.window, null);
	await ctx.bridge.invoke(ctx.window, ctx.binding, "overview", null, ctx.application);
	ctx.processes = await packageChildren(ctx.packageRoot);
	expect(ctx.processes).toHaveLength(2);
	await createWritableSession(ctx);
}

export function expectAbort(error) {
	const messages = errorMessages(error);
	expect(messages.some((message) => /abort|cancel/i.test(message))).toBe(true);
}

function errorMessages(error) {
	return error instanceof AggregateError ? error.errors.flatMap(errorMessages) : [error.message];
}
