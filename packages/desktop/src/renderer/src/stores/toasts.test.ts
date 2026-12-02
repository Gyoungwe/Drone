import { afterEach, describe, expect, it, vi } from "vitest";
import { pushToast, useToastsStore } from "./toasts";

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
});
