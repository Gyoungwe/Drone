import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";

const loggerMock = vi.hoisted(() => ({
	debug: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
}));

vi.mock("../log", () => ({
	createLogger: () => loggerMock,
}));

import { createSessionExtensionDiagnostics } from "./extension-errors";

describe("createSessionExtensionDiagnostics (T902 AbortError filtering)", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("downgrades AbortError and aborted messages to debug without recording extension_error trace", () => {
		const session = { sessionId: "sess-1" } as unknown as AgentSession;
		const traces = { recordCustom: vi.fn() };
		const diag = createSessionExtensionDiagnostics(session, traces);

		diag.onError({
			extensionPath: "/ext/pi-knowledge/index.mjs",
			event: "message_start",
			error: "This operation was aborted",
		});
		diag.onError({
			extensionPath: "/ext/pi-knowledge/index.mjs",
			event: "before_agent_start",
			error: "AbortError: request aborted",
		});

		expect(loggerMock.error).not.toHaveBeenCalled();
		expect(traces.recordCustom).not.toHaveBeenCalled();
		expect(loggerMock.debug).toHaveBeenCalledTimes(2);
	});

	it("keeps logging error and recording trace for non-abort extension failures", () => {
		const session = { sessionId: "sess-2" } as unknown as AgentSession;
		const traces = { recordCustom: vi.fn() };
		const diag = createSessionExtensionDiagnostics(session, traces);

		diag.onError({
			extensionPath: "/ext/other/index.mjs",
			event: "tool_call",
			error: "Unexpected schema mismatch",
		});

		expect(loggerMock.error).toHaveBeenCalledTimes(1);
		expect(traces.recordCustom).toHaveBeenCalledWith(
			"sess-2",
			"extension_error",
			expect.objectContaining({ event: "tool_call", error: "Unexpected schema mismatch" }),
		);
	});
});
