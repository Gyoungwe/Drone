import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { notifySessionAbortStarted, onSessionAbortStarted } from "./events-bridge-abort-gate";
import { NshPipeServer } from "./transport";

function parseFrames(chunks: string[]): Array<Record<string, unknown>> {
	return chunks
		.join("")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

it("exempts sessions.abort and ops.approveAction from the 64 in-flight BUSY cap and drops buffered deltas at 0ms", async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	const chunks: string[] = [];
	output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

	const resolvers: Array<() => void> = [];
	const invoked: string[] = [];
	const abortNotifications: string[] = [];
	const unsubAbort = onSessionAbortStarted((sid) => abortNotifications.push(sid));

	const server = new NshPipeServer({
		streamCoalesceWindowMs: 500,
		onInvoke: async (method) => {
			invoked.push(method);
			if (method === "slow.work") {
				await new Promise<void>((resolve) => resolvers.push(resolve));
				return { ok: true };
			}
			return { ok: true, method };
		},
	});
	server.attachStdio(input, output);

	try {
		input.write(`${JSON.stringify({ type: "hello", protocolVersion: 1 })}\n`);
		// Fill all 64 normal in-flight slots.
		for (let i = 0; i < 64; i += 1) {
			input.write(`${JSON.stringify({ type: "invoke", id: `slow-${i}`, method: "slow.work", args: [] })}\n`);
		}
		// 65th normal call must receive BUSY.
		input.write(
			`${JSON.stringify({ type: "invoke", id: "normal-65", method: "sessions.list", args: [] })}\n`,
		);

		// Buffer a coalesced delta for s-hot (first chunk emits immediately; second chunk stays buffered in coalescer).
		server.emitEvent({ type: "stream_delta", sessionId: "s-hot", messageId: "m1", delta: "chunk-1" });
		server.emitEvent({
			type: "stream_delta",
			sessionId: "s-hot",
			messageId: "m1",
			delta: "buffered-dirty-chunk",
		});

		// High-priority control-plane RPCs MUST bypass the 64 BUSY cap and succeed immediately.
		input.write(
			`${JSON.stringify({ type: "invoke", id: "abort-1", method: "sessions.abort", args: ["s-hot"] })}\n`,
		);
		input.write(
			`${JSON.stringify({ type: "invoke", id: "approve-1", method: "ops.approveAction", args: ["req-1", "once"] })}\n`,
		);

		await new Promise((r) => setTimeout(r, 30));
		const frames = parseFrames(chunks);

		const busyFrame = frames.find((f) => f.type === "result" && f.id === "normal-65");
		expect(busyFrame).toMatchObject({ ok: false, code: "BUSY" });

		const abortResult = frames.find((f) => f.type === "result" && f.id === "abort-1");
		expect(abortResult).toMatchObject({ ok: true, data: { ok: true, method: "sessions.abort" } });

		const approveResult = frames.find((f) => f.type === "result" && f.id === "approve-1");
		expect(approveResult).toMatchObject({ ok: true, data: { ok: true, method: "ops.approveAction" } });

		expect(abortNotifications).toEqual(["s-hot"]);

		// Flushing after abort must NOT emit the dropped buffered chunk.
		server.flushEvents();
		const allFrames = parseFrames(chunks);
		const dirty = allFrames.some(
			(f) => f.type === "event" && JSON.stringify(f.event).includes("buffered-dirty-chunk"),
		);
		expect(dirty).toBe(false);
		expect(invoked).toContain("sessions.abort");
		expect(invoked).toContain("ops.approveAction");
	} finally {
		unsubAbort();
		for (const r of resolvers) r();
		await server.close();
	}
});

it("caps high-priority control-plane concurrency and drops coalesced deltas on internal cascading abort", async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	const chunks: string[] = [];
	output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

	const resolvers: Array<() => void> = [];
	const abortNotifications: string[] = [];
	const unsubAbort = onSessionAbortStarted((sid) => abortNotifications.push(sid));

	const server = new NshPipeServer({
		streamCoalesceWindowMs: 500,
		onInvoke: async () => {
			await new Promise<void>((resolve) => resolvers.push(resolve));
			return { ok: true };
		},
	});
	server.attachStdio(input, output);

	try {
		input.write(`${JSON.stringify({ type: "hello", protocolVersion: 1 })}\n`);
		// Fill all 32 reserved high-priority control-plane slots.
		for (let i = 0; i < 32; i += 1) {
			input.write(
				`${JSON.stringify({ type: "invoke", id: `hp-${i}`, method: "ops.approveAction", args: [`r-${i}`, "once"] })}\n`,
			);
		}
		// 33rd high-priority call must receive BUSY and must NOT fire abort notification.
		input.write(
			`${JSON.stringify({ type: "invoke", id: "hp-overflow", method: "sessions.abort", args: ["s-rejected"] })}\n`,
		);

		// Internal cascading abort (without RPC) must drop buffered deltas for s-child before aborted frame flushes.
		server.emitEvent({ type: "stream_delta", sessionId: "s-child", messageId: "mc", delta: "first" });
		server.emitEvent({
			type: "stream_delta",
			sessionId: "s-child",
			messageId: "mc",
			delta: "stale-child-chunk",
		});
		notifySessionAbortStarted("s-child");
		server.emitEvent({
			type: "stream_delta",
			sessionId: "s-child",
			messageId: "mc",
			delta: "",
			done: true,
			aborted: true,
		} as never);
		server.flushEvents();

		await new Promise((r) => setTimeout(r, 30));
		const frames = parseFrames(chunks);
		expect(frames.find((f) => f.type === "result" && f.id === "hp-overflow")).toMatchObject({
			ok: false,
			code: "BUSY",
		});
		expect(abortNotifications).not.toContain("s-rejected");
		expect(
			frames.some((f) => f.type === "event" && JSON.stringify(f.event).includes("stale-child-chunk")),
		).toBe(false);
	} finally {
		unsubAbort();
		for (const r of resolvers) r();
		await server.close();
	}
});
