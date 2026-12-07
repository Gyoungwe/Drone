import { afterEach, describe, expect, it, vi } from "vitest";
import { clearInfoToasts, MAX_VISIBLE_TOASTS, pushToast, toastDurationMs, useToastsStore } from "./toasts";

afterEach(() => {
	vi.useRealTimers();
	useToastsStore.setState({ toasts: [] });
});

describe("toasts", () => {
	it("shows one toast when the same notice arrives again while it is still on screen", () => {
		vi.useFakeTimers();
		pushToast("warning", "toast.extensionNotification", "Ignored settings");
		pushToast("warning", "toast.extensionNotification", "Ignored settings");
		pushToast("warning", "toast.extensionNotification", "Other notice");
		expect(useToastsStore.getState().toasts.map((t) => t.detail)).toEqual([
			"Ignored settings",
			"Other notice",
		]);
		vi.advanceTimersByTime(20_000);
		pushToast("warning", "toast.extensionNotification", "Ignored settings");
		expect(useToastsStore.getState().toasts).toHaveLength(1);
	});

	it("caps visible toasts at 2 and shortens info duration to 2500ms", () => {
		vi.useFakeTimers();
		expect(MAX_VISIBLE_TOASTS).toBe(2);
		expect(toastDurationMs(undefined, "info")).toBe(2500);
		expect(toastDurationMs(undefined, "error")).toBe(4500);

		pushToast("info", "toast.extensionNotification", "First");
		pushToast("info", "toast.extensionNotification", "Second");
		pushToast("warning", "toast.extensionNotification", "Third");
		expect(useToastsStore.getState().toasts.map((t) => t.detail)).toEqual(["Second", "Third"]);

		vi.advanceTimersByTime(2500);
		expect(useToastsStore.getState().toasts.map((t) => t.detail)).toEqual(["Third"]);
		vi.advanceTimersByTime(4000);
		expect(useToastsStore.getState().toasts).toHaveLength(0);
	});

	it("clears only info toasts via clearInfoToasts while preserving warnings and errors", () => {
		vi.useFakeTimers();
		pushToast("info", "toast.extensionNotification", "Saved");
		pushToast("error", "toast.extensionNotification", "Failed");
		clearInfoToasts();
		expect(useToastsStore.getState().toasts.map((t) => t.severity)).toEqual(["error"]);
	});
});
