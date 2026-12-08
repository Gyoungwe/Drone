// @vitest-environment jsdom
import type { AskRequest, PendingPromptsSnapshot, PermissionRequest, TrustRequest } from "@drone/shared";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTranscriptStore } from "../stores/transcript";
import { useConfirmRequests } from "./use-confirm-requests";

const noop = () => undefined;
const noopOff = () => noop;

function createMockPi(snapshotPromise: Promise<PendingPromptsSnapshot>) {
	let emitAsk: ((req: AskRequest) => void) | undefined;
	let emitAskResolved: ((res: { sessionId: string; requestId: string }) => void) | undefined;
	let emitPermResolved: ((res: { sessionId: string; requestId: string }) => void) | undefined;
	(window as unknown as { pi: Record<string, unknown> }).pi = {
		onSessionEvent: vi.fn(noopOff),
		onPermissionRequest: vi.fn(noopOff),
		onPermissionResolved: vi.fn((cb: (res: { sessionId: string; requestId: string }) => void) => {
			emitPermResolved = cb;
			return noop;
		}),
		onTrustRequest: vi.fn(noopOff),
		onAskRequest: vi.fn((cb: (req: AskRequest) => void) => {
			emitAsk = cb;
			return noop;
		}),
		onAskResolved: vi.fn((cb: (res: { sessionId: string; requestId: string }) => void) => {
			emitAskResolved = cb;
			return noop;
		}),
		listPendingPrompts: vi.fn(() => snapshotPromise),
		respondAsk: vi.fn(async () => true),
		respondTrust: vi.fn(async () => undefined),
		setAttentionBadge: vi.fn(async () => undefined),
	};
	return {
		emitAsk: (req: AskRequest) => emitAsk?.(req),
		emitAskResolved: (res: { sessionId: string; requestId: string }) => emitAskResolved?.(res),
		emitPermResolved: (res: { sessionId: string; requestId: string }) => emitPermResolved?.(res),
	};
}

const PERM_PENDING: PermissionRequest = {
	id: "perm-1",
	sessionId: "s-1",
	title: "bash",
	message: "Run command",
	kind: "command",
};
const PERM_GONE: PermissionRequest = {
	id: "perm-gone",
	sessionId: "s-1",
	title: "bash",
	message: "Already answered",
	kind: "command",
};
const ASK_PENDING: AskRequest = {
	id: "ask-1",
	sessionId: "s-1",
	toolCallId: "tc-1",
	title: "Confirm",
	questions: [
		{ id: "q1", type: "text", label: "Answer", prompt: "Enter answer", required: false, options: [] },
	],
};
const TRUST_PENDING: TrustRequest = {
	id: "trust-1",
	cwd: "/workspace/proj",
	options: [{ key: "trust" }, { key: "deny" }],
};

describe("useConfirmRequests — A3 reload hydration & deduplication", () => {
	afterEach(() => {
		cleanup();
		useTranscriptStore.setState({ bySession: {} });
		vi.restoreAllMocks();
	});

	it("hydrates pending permissions, asks, and trusts on mount and deduplicates with live events", async () => {
		let resolveSnapshot!: (snapshot: PendingPromptsSnapshot) => void;
		const bus = createMockPi(
			new Promise<PendingPromptsSnapshot>((resolve) => {
				resolveSnapshot = resolve;
			}),
		);
		const { result } = renderHook(() => useConfirmRequests("s-1"));

		act(() => {
			bus.emitAsk(ASK_PENDING);
			bus.emitPermResolved({ sessionId: "s-1", requestId: "perm-gone" });
		});
		await act(async () => {
			resolveSnapshot({
				permissions: [PERM_PENDING, PERM_GONE],
				asks: [ASK_PENDING],
				trusts: [TRUST_PENDING],
			});
		});

		await waitFor(() => {
			expect(result.current.inlineAsk?.id).toBe("ask-1");
			expect(result.current.sessionAsks).toBe(1);
			expect(result.current.trustRequests.map((t) => t.id)).toEqual(["trust-1"]);
		});
		expect(useTranscriptStore.getState().bySession["s-1"]?.pendingPermissions.map((p) => p.id)).toEqual([
			"perm-1",
		]);

		act(() => {
			bus.emitAsk(ASK_PENDING);
			useTranscriptStore.getState().addPermission("s-1", PERM_PENDING);
		});
		expect(result.current.sessionAsks).toBe(1);
		expect(useTranscriptStore.getState().bySession["s-1"]?.pendingPermissions).toHaveLength(1);

		act(() => bus.emitAskResolved({ sessionId: "s-1", requestId: "ask-1" }));
		expect(result.current.inlineAsk).toBeUndefined();
	});

	it("prevents zombie resurrection when ask, trust, or local permission resolves before late snapshot arrives", async () => {
		let resolveSnapshot!: (snapshot: PendingPromptsSnapshot) => void;
		const bus = createMockPi(
			new Promise<PendingPromptsSnapshot>((resolve) => {
				resolveSnapshot = resolve;
			}),
		);
		const { result } = renderHook(() => useConfirmRequests("s-1"));

		// Simulate live prompts arriving and getting resolved locally/remotely BEFORE listPendingPrompts settles
		act(() => {
			useTranscriptStore.getState().addPermission("s-1", PERM_GONE);
			useTranscriptStore.getState().resolvePermission("s-1", PERM_GONE.id);
			bus.emitAsk(ASK_PENDING);
			bus.emitAskResolved({ sessionId: "s-1", requestId: ASK_PENDING.id });
			result.current.respondTrust(TRUST_PENDING.id, 0);
		});

		await act(async () => {
			resolveSnapshot({
				permissions: [PERM_PENDING, PERM_GONE],
				asks: [ASK_PENDING],
				trusts: [TRUST_PENDING],
			});
		});

		await waitFor(() => {
			expect(useTranscriptStore.getState().bySession["s-1"]?.pendingPermissions.map((p) => p.id)).toEqual([
				"perm-1",
			]);
		});
		expect(result.current.inlineAsk).toBeUndefined();
		expect(result.current.trustRequests).toEqual([]);
	});
});
