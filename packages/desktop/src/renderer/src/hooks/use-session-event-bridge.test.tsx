// @vitest-environment jsdom
import type { SessionEventEnvelope } from "@drone/shared";
import { act, cleanup, render, screen } from "@testing-library/react";
import React, { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../i18n";
import { useCatalogStore } from "../stores/catalog";
import { useSessionsStore } from "../stores/sessions";
import { useToastsStore } from "../stores/toasts";
import { useTranscriptStore } from "../stores/transcript";
import { ToastStack } from "../v2/blocks/ToastStack";
import { useSessionEventBridge } from "./use-session-event-bridge";

const onTrustRequest = () => {};
function App() {
	useSessionEventBridge({ onTrustRequest });
	return createElement(ToastStack);
}
beforeEach(() => {
	vi.stubGlobal("React", React);
	vi.useFakeTimers();
	useToastsStore.setState({ toasts: [] });
	useTranscriptStore.setState({ bySession: {} });
	useI18nStore.setState({ language: "en" });
});
afterEach(() => {
	cleanup();
	vi.runOnlyPendingTimers();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	useSessionsStore.setState({ activeSessionId: null });
	useCatalogStore.setState({ lifecycleReceipts: {}, configuredPackages: null });
});

it("renders generic session notifications as localized severity toasts and removes its IPC subscription", () => {
	const listeners = new Set<(event: SessionEventEnvelope) => void>();
	const offEvent = vi.fn();
	Object.defineProperty(window, "pi", {
		configurable: true,
		value: {
			onEvent: (listener: (event: SessionEventEnvelope) => void) => {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
					offEvent();
				};
			},
			onPermissionRequest: () => () => {},
			onPermissionResolved: () => () => {},
			onTrustRequest: () => () => {},
		},
	});
	const view = render(createElement(App));
	useSessionsStore.setState({ activeSessionId: "child" });
	act(() => {
		for (const listener of listeners) listener({ sessionId: "parent", event: { type: "agent_start" } });
	});
	const parentTranscript = useTranscriptStore.getState().bySession;
	act(() => {
		for (const severity of ["info", "warning", "error"] as const)
			for (const listener of listeners)
				listener({
					sessionId: "child",
					event: { type: "extension_notification", severity, message: `Extension ${severity}` },
				});
	});
	expect(screen.getAllByText("Extension notification")).toHaveLength(3);
	expect(screen.getByRole("alert").textContent).toContain("Extension error");
	expect(useToastsStore.getState().toasts.map((toast) => toast.severity)).toEqual([
		"info",
		"warning",
		"error",
	]);
	expect(useTranscriptStore.getState().bySession).toBe(parentTranscript);
	expect(useTranscriptStore.getState().bySession.child).toBeUndefined();
	act(() => useI18nStore.setState({ language: "zh" }));
	expect(screen.getAllByText("扩展通知")).toHaveLength(3);
	view.unmount();
	expect(offEvent).toHaveBeenCalledOnce();
	expect(listeners.size).toBe(0);
	act(() => vi.advanceTimersByTime(4500));
	expect(useToastsStore.getState().toasts).toEqual([]);
});

it("suppresses cross-session and background MCP noise while showing localized category titles", () => {
	const listeners = new Set<(event: SessionEventEnvelope) => void>();
	const noopOff = () => vi.fn();
	Object.defineProperty(window, "pi", {
		configurable: true,
		value: {
			onEvent: (listener: (event: SessionEventEnvelope) => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			onPermissionRequest: noopOff,
			onPermissionResolved: noopOff,
			onTrustRequest: noopOff,
		},
	});
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ activeSessionId: "active-session" });
	const view = render(createElement(App));

	act(() => {
		for (const listener of listeners) {
			listener({
				sessionId: "background-session",
				event: { type: "extension_notification", severity: "warning", message: "后台会话通知不应弹窗" },
			});
			listener({
				sessionId: "active-session",
				event: {
					type: "extension_notification",
					severity: "warning",
					message: "playwright-chrome: failed to connect",
				},
			});
			listener({
				sessionId: "active-session",
				event: {
					type: "extension_notification",
					severity: "warning",
					message: "/Users/u/.pi/agent/mcp.json: Ignored settings: foo",
				},
			});
			listener({
				sessionId: "active-session",
				event: {
					type: "extension_notification",
					severity: "warning",
					message: "能力索引：已跳过 1 个冲突项",
				},
			});
			listener({
				sessionId: "active-session",
				event: {
					type: "extension_notification",
					severity: "warning",
					message: "Model is no longer available",
				},
			});
		}
	});

	expect(useToastsStore.getState().toasts).toHaveLength(2);
	expect(screen.getByText("技能索引提示")).toBeTruthy();
	expect(screen.getByText("模型状态提示")).toBeTruthy();
	expect(screen.queryByText("后台会话通知不应弹窗")).toBeNull();
	expect(screen.queryByText(/playwright-chrome/)).toBeNull();
	view.unmount();
});
