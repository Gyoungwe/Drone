import type { SessionEvent } from "@drone/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StreamGuard } from "../src/session/stream-guard";
import { createEventPipeline } from "../src/session-engine/event-pipeline";
import { SessionService } from "../src/session-service";

const emit = (backend: SessionService, event: unknown) =>
	(backend as unknown as { emitEvent: (sessionId: string, event: SessionEvent) => void }).emitEvent(
		"s1",
		event as SessionEvent,
	);

describe("SessionService event pipeline boundaries", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("trace failure is open and fanout still receives the projected event", () => {
		const backend = new SessionService();
		const traces = backend as unknown as { traces: { record: () => void } };
		traces.traces.record = () => {
			throw new Error("trace unavailable");
		};
		const received: SessionEvent[] = [];
		backend.onEvent((_sessionId, event) => received.push(event));

		const event = { type: "queue_update", followUp: [] } as unknown as SessionEvent;
		emit(backend, event);

		expect(received).toEqual([event]);
		backend.dispose();
	});
});

describe("stream guard pipeline stage", () => {
	it.each([
		{
			name: "whitespace",
			limits: { wsRunBytes: 3, totalBytes: 100 },
			delta: " \n\n\n",
			verdict: "trip_whitespace",
		},
		{
			name: "oversize",
			limits: { wsRunBytes: 100, totalBytes: 3 },
			delta: "abcd",
			verdict: "trip_oversize",
		},
	])("$name trip drops the event before fanout", ({ limits, delta, verdict }) => {
		const guard = new StreamGuard(limits);
		const forwarded: SessionEvent[] = [];
		let seenVerdict: string | undefined;
		const event = {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta, contentIndex: 0 },
		} as unknown as SessionEvent;
		const result = createEventPipeline<SessionEvent, string>([
			{
				name: "stream-guard",
				failMode: "closed",
				run: (current, sessionId) => {
					seenVerdict = guard.inspect(sessionId, current);
					return seenVerdict === "pass" ? current : null;
				},
			},
			{
				name: "fanout",
				failMode: "open",
				run: (current) => {
					forwarded.push(current);
					return current;
				},
			},
		]).run(event, "s1");

		expect(seenVerdict).toBe(verdict);
		expect(guard.inspect("s1", event)).toBe("suppress");
		expect(result).toBeNull();
		expect(forwarded).toHaveLength(0);
	});
});
