/**
 * Opt-in installed-artifact lifecycle acceptance; each test owns an isolated runtime and SDK session.
 * Run it against the highest compatible pi-knowledge Release (0.5.0 when written; move up with each
 * release). The blocked operation is the evidence specialist's host `model.toolStep`, which holds an agent slot.
 */
import { expect, it } from "vitest";
import {
	blockCapability,
	blockDelegation,
	closeWritableSession,
	delegationResults,
	disableKnowledge,
	expectAbort,
	expectFreshDelegation,
	expectWorkersReleased,
	finishCanceledCapability,
	finishRevokedDelegation,
	reenableKnowledge,
	trackLifecycle,
} from "./packed-knowledge-runtime/lifecycle.mjs";
import { withLifecycle } from "./packed-knowledge-runtime/lifecycle-fixture.mjs";

it.skipIf(!process.env.DRONE_KNOWLEDGE_TARBALL)(
	"caller cancel drops a late specialist reply and permits another delegation on the same SDK session",
	async () =>
		withLifecycle(async (ctx) => {
			const sessionId = ctx.writeSession.sessionId;
			const gate = await blockDelegation(ctx);
			const aborting = ctx.writeSession.abort();
			trackLifecycle(ctx, aborting);
			const result = await finishRevokedDelegation(ctx, gate);
			await aborting;
			expect(result.status, JSON.stringify(result)).toBe("fulfilled");
			const [failed] = delegationResults(ctx.writeSession.messages);
			expect(failed?.isError).toBe(true);
			expect(JSON.stringify(failed.content)).toMatch(/abort|cancel/i);
			await expectFreshDelegation(ctx);
			expect(ctx.writeSession.sessionId).toBe(sessionId);
		}),
	120000,
);

it.skipIf(!process.env.DRONE_KNOWLEDGE_TARBALL)(
	"session close drains the last native owner and ignores a late specialist reply",
	async () =>
		withLifecycle(async (ctx) => {
			// Remove the UI lease first: closing this SDK session must now release the shared owner.
			await ctx.bridge.revoke("knowledge-artifact", ctx.window.id);
			const sessionId = ctx.writeSession.sessionId;
			const gate = await blockDelegation(ctx);
			const closing = closeWritableSession(ctx);
			trackLifecycle(ctx, closing);
			await finishRevokedDelegation(ctx, gate);
			await closing;
			expect(ctx.sessions.has(sessionId)).toBe(false);
			await expectWorkersReleased(ctx);
		}),
	120000,
);

it.skipIf(!process.env.DRONE_KNOWLEDGE_TARBALL)(
	"plugin disable stops an in-flight delegation and releases its workers",
	async () =>
		withLifecycle(async (ctx) => {
			const gate = await blockDelegation(ctx);
			const stopping = disableKnowledge(ctx);
			await finishRevokedDelegation(ctx, gate);
			await stopping;
			await expectWorkersReleased(ctx);
			await expect(
				ctx.bridge.invoke(ctx.window, ctx.binding, "overview", null, ctx.writeSelection),
			).rejects.toThrow();
		}),
	120000,
);

it.skipIf(!process.env.DRONE_KNOWLEDGE_TARBALL)(
	"re-enable after in-flight disable creates a usable owner and completes a fresh SDK delegation",
	async () =>
		withLifecycle(async (ctx) => {
			const previousSessionId = ctx.writeSession.sessionId;
			const previousPids = ctx.processes.map((child) => child.pid);
			const gate = await blockDelegation(ctx);
			const stopping = disableKnowledge(ctx);
			await finishRevokedDelegation(ctx, gate);
			await stopping;
			await expectWorkersReleased(ctx);
			await reenableKnowledge(ctx);
			expect(ctx.writeSession.sessionId).not.toBe(previousSessionId);
			expect(ctx.processes.some((child) => previousPids.includes(child.pid))).toBe(false);
			await expectFreshDelegation(ctx);
		}),
	120000,
);

it.skipIf(!process.env.DRONE_KNOWLEDGE_TARBALL)(
	"window caller cancel drops a withheld capability result and permits another read",
	async () =>
		withLifecycle(async (ctx) => {
			const requestId = "lifecycle-window-read";
			const input = { revision: ctx.overview.binding.revision, path: ctx.sharedNote };
			const read = (id) =>
				ctx.bridge.invoke(ctx.window, ctx.binding, "readNote", input, ctx.writeSelection, id);
			const gate = await blockCapability(ctx, "files.readText", () => read(requestId));
			const canceling = ctx.bridge.cancel(ctx.window, ctx.binding, ctx.writeSelection, requestId);
			trackLifecycle(ctx, canceling);
			expectAbort(await finishCanceledCapability(gate));
			expect(await canceling).toBe(true);
			expect(await read()).toMatchObject({ missing: false, path: ctx.sharedNote });
		}),
	120000,
);
