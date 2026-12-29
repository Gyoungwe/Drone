import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { makePermissionGateExtensions } from "./host-gate";

type ToolCallHandler = ExtensionHandler<ToolCallEvent, ToolCallEventResult>;

function createTestGate(agentDir: string, proj: string) {
	let receivedSignal: AbortSignal | undefined;
	let markConfirmEntered: (() => void) | undefined;
	const confirmEntered = new Promise<void>((resolve) => {
		markConfirmEntered = resolve;
	});
	const { gate } = makePermissionGateExtensions(agentDir, {
		projectRoot: proj,
		confirm: (_title, _message, _meta, signal) => {
			receivedSignal = signal;
			markConfirmEntered?.();
			return new Promise<boolean>((resolve) => {
				if (signal?.aborted) return resolve(false);
				signal?.addEventListener("abort", () => resolve(false), { once: true });
			});
		},
	});
	let handler: ToolCallHandler | undefined;
	if (typeof gate === "function" || !("factory" in gate)) throw new Error("Expected named inline extension");
	gate.factory({
		on: (name: string, fn: ToolCallHandler) => {
			if (name === "tool_call") handler = fn;
		},
	} as unknown as ExtensionAPI);
	if (!handler) throw new Error("Expected tool_call handler");
	return { handler, confirmEntered, getReceivedSignal: () => receivedSignal };
}

it("forwards ctx.signal to confirm and unblocks immediately on abort without waiting 120s", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "host-gate-abort-agent-"));
	const proj = mkdtempSync(join(tmpdir(), "host-gate-abort-proj-"));
	mkdirSync(join(agentDir, "drone"), { recursive: true });
	writeFileSync(
		join(agentDir, "drone", "permissions.json"),
		JSON.stringify({ rules: { bash: { "*": "ask" } } }),
	);
	const { handler, confirmEntered, getReceivedSignal } = createTestGate(agentDir, proj);
	const ac = new AbortController();
	const ctx = { cwd: proj, signal: ac.signal } as unknown as ExtensionContext;
	try {
		const pending = handler(
			{
				type: "tool_call",
				toolCallId: "tc-abort",
				toolName: "bash",
				input: { command: "echo hi" },
			} as ToolCallEvent,
			ctx,
		);
		await confirmEntered;
		const abortedAt = performance.now();
		ac.abort(new Error("aborted"));
		const result = await pending;
		expect(performance.now() - abortedAt).toBeLessThan(200);
		expect(getReceivedSignal()).toBe(ac.signal);
		expect(result).toMatchObject({ block: true });
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(proj, { recursive: true, force: true });
	}
});

it("suppresses late rejection after abort without unhandledRejection and stays fail-closed", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "host-gate-unhandled-agent-"));
	const proj = mkdtempSync(join(tmpdir(), "host-gate-unhandled-proj-"));
	mkdirSync(join(agentDir, "drone"), { recursive: true });
	writeFileSync(
		join(agentDir, "drone", "permissions.json"),
		JSON.stringify({ rules: { bash: { "*": "ask" } } }),
	);
	let rejectConfirm: ((err: Error) => void) | undefined;
	let markEntered: (() => void) | undefined;
	const entered = new Promise<void>((resolve) => {
		markEntered = resolve;
	});
	const { gate } = makePermissionGateExtensions(agentDir, {
		projectRoot: proj,
		confirm: () => {
			markEntered?.();
			return new Promise<boolean>((_resolve, reject) => {
				rejectConfirm = reject;
			});
		},
	});
	let handler: ToolCallHandler | undefined;
	if (typeof gate === "function" || !("factory" in gate)) throw new Error("Expected named inline extension");
	gate.factory({
		on: (name: string, fn: ToolCallHandler) => {
			if (name === "tool_call") handler = fn;
		},
	} as unknown as ExtensionAPI);
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	const ac = new AbortController();
	const ctx = { cwd: proj, signal: ac.signal } as unknown as ExtensionContext;
	try {
		const pending = handler?.(
			{
				type: "tool_call",
				toolCallId: "tc-late-reject",
				toolName: "bash",
				input: { command: "echo hi" },
			} as ToolCallEvent,
			ctx,
		);
		await entered;
		ac.abort(new Error("aborted"));
		expect(await pending).toMatchObject({ block: true });
		rejectConfirm?.(new Error("late confirm failure"));
		await new Promise((r) => setTimeout(r, 20));
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(proj, { recursive: true, force: true });
	}
});
