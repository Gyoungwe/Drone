import type { SessionEvent } from "@drone/shared";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionRegistry } from "../src/session/registry";
import { SessionService } from "../src/session-service";

const backends: SessionService[] = [];
function harness(baseUrl?: string) {
	const backend = new SessionService({ defaultCwd: "/tmp", projectTrust: false, permissionGates: false });
	backends.push(backend);
	const abort = vi.fn(async () => {});
	const internal = backend as unknown as {
		registry: SessionRegistry;
		emitEvent: (sid: string, event: SessionEvent) => void;
	};
	internal.registry.add({
		session: {
			sessionId: "s1",
			model: baseUrl ? { provider: "custom", id: "local-llm", baseUrl } : undefined,
			dispose: () => {},
			abort,
		} as unknown as AgentSession,
		unsubscribe: () => {},
		cwd: "/tmp",
	});
	const received: Array<{
		type: string;
		status?: string;
		timeoutMs?: number;
		severity?: string;
		message?: string;
	}> = [];
	backend.onEvent((_sid, event) => received.push(event as (typeof received)[number]));
	return {
		backend,
		abort,
		received,
		emit: (event: unknown) => internal.emitEvent("s1", event as SessionEvent),
	};
}
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
	for (const backend of backends.splice(0)) await backend.dispose();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});
describe("model response silence at the backend delivery boundary", () => {
	it("warns after 60 seconds without provider events and aborts once after five minutes", async () => {
		const h = harness();
		h.emit({ type: "turn_start" });
		h.emit({ type: "message_start", message: { role: "user", content: "research" } });
		h.emit({ type: "message_end", message: { role: "user", content: "research" } });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(h.received).toContainEqual(expect.objectContaining({ type: "model_wait", status: "waiting" }));
		await vi.advanceTimersByTimeAsync(240_000);
		expect(h.received).toContainEqual(expect.objectContaining({ type: "model_wait", status: "timed-out" }));
		expect(h.abort).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(600_000);
		expect(h.abort).toHaveBeenCalledOnce();
	});
	it("does not claim stopped before abort resolves", async () => {
		const h = harness();
		let finish!: () => void;
		h.abort.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);
		h.emit({ type: "turn_start" });
		await vi.advanceTimersByTimeAsync(300_000);
		expect(h.received.at(-1)).toMatchObject({ type: "model_wait", status: "stopping" });
		expect(h.received.some((e) => e.status === "timed-out")).toBe(false);
		finish();
		await vi.advanceTimersByTimeAsync(0);
		expect(h.received.at(-1)).toMatchObject({ status: "timed-out" });
	});
	it("reports a sanitized stop failure instead of claiming termination", async () => {
		const h = harness();
		h.abort.mockRejectedValueOnce(new Error("abort failed token=private-value"));
		h.emit({ type: "turn_start" });
		await vi.advanceTimersByTimeAsync(300_000);
		expect(h.received.at(-1)).toMatchObject({
			status: "stop-failed",
			errorMessage: "abort failed token=[redacted]",
		});
		expect(h.received.some((e) => e.status === "timed-out")).toBe(false);
	});
	it("keeps ordinary provider deltas visible without a selected native delivery policy", async () => {
		vi.stubEnv("DRONE_KNOWLEDGE_DIR", "/fixture/vault");
		const h = harness();
		h.emit({ type: "turn_start" });
		h.emit({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", delta: "ordinary", contentIndex: 0 },
		});
		expect(h.received.some((event) => event.type === "message_update")).toBe(true);
	});
	it.each(["tool_execution_start", "compaction_start", "auto_retry_start", "agent_end", "agent_settled"])(
		"does not time out %s",
		async (type) => {
			const h = harness();
			h.emit({ type: "turn_start" });
			h.emit({ type });
			await vi.advanceTimersByTimeAsync(600_000);
			expect(h.abort).not.toHaveBeenCalled();
			expect(h.received.some((e) => e.type === "model_wait")).toBe(false);
		},
	);
	it("cleans up waiting when a session is closed", async () => {
		const h = harness();
		h.emit({ type: "turn_start" });
		await h.backend.closeSession("s1");
		expect(h.abort).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(600_000);
		expect(h.abort).toHaveBeenCalledOnce();
	});
	it("excludes tool approval time and starts a new deadline for the next model turn", async () => {
		const h = harness();
		h.emit({ type: "turn_start" });
		h.emit({ type: "message_end", message: { role: "assistant", stopReason: "toolUse" } });
		h.emit({ type: "tool_execution_start", toolName: "task_plan" });
		await vi.advanceTimersByTimeAsync(600_000);
		expect(h.abort).not.toHaveBeenCalled();
		h.emit({ type: "tool_execution_end", toolName: "task_plan" });
		h.emit({ type: "turn_start" });
		await vi.advanceTimersByTimeAsync(300_000);
		expect(h.abort).toHaveBeenCalledOnce();
	});
	it("a user stop clears the warning and prevents a later automatic abort", async () => {
		const h = harness();
		h.emit({ type: "turn_start" });
		await vi.advanceTimersByTimeAsync(60_000);
		await h.backend.abort("s1");
		expect(h.received.at(-1)).toMatchObject({ type: "model_wait", status: "resumed" });
		await vi.advanceTimersByTimeAsync(600_000);
		expect(h.abort).toHaveBeenCalledOnce();
	});
	it("disposing the backend releases all response deadlines", async () => {
		const h = harness();
		h.emit({ type: "turn_start" });
		await h.backend.dispose();
		expect(h.abort).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(600_000);
		expect(h.abort).toHaveBeenCalledOnce();
		expect(h.received.some((e) => e.type === "model_wait")).toBe(false);
	});
	it("relaxes timeout for local/EasyTier endpoints (120s prefill hint, no abort at 300s, timeout at 1200s)", async () => {
		const h = harness("http://10.126.126.5:8080/v1");
		h.emit({ type: "turn_start" });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(h.received.some((e) => e.type === "model_wait")).toBe(false);

		await vi.advanceTimersByTimeAsync(60_000);
		expect(h.received).toContainEqual(
			expect.objectContaining({ type: "model_wait", status: "waiting", timeoutMs: 1_200_000 }),
		);
		expect(h.received).toContainEqual(
			expect.objectContaining({
				type: "extension_notification",
				severity: "info",
				message: "本地模型正在 Prefill，请耐心等待",
			}),
		);

		await vi.advanceTimersByTimeAsync(180_000);
		expect(h.abort).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(900_000);
		expect(h.abort).toHaveBeenCalledOnce();
		expect(h.received).toContainEqual(
			expect.objectContaining({ type: "model_wait", status: "timed-out", timeoutMs: 1_200_000 }),
		);
	});
	it("keeps 300s timeout for cloud and spoofed hostnames", async () => {
		const h = harness("https://127.0.0.1.evil.com/v1");
		h.emit({ type: "turn_start" });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(h.received).toContainEqual(
			expect.objectContaining({ type: "model_wait", status: "waiting", timeoutMs: 300_000 }),
		);
		await vi.advanceTimersByTimeAsync(240_000);
		expect(h.abort).toHaveBeenCalledOnce();
		expect(h.received).toContainEqual(
			expect.objectContaining({ type: "model_wait", status: "timed-out", timeoutMs: 300_000 }),
		);
	});
});
