// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { pushToast, useToastsStore } from "../../stores/toasts";
import { ToastStack } from "./ToastStack";

vi.stubGlobal("React", React);

beforeEach(() => useI18nStore.setState({ language: "zh" }));
afterEach(() => {
	cleanup();
	useToastsStore.setState({ toasts: [] });
});

describe("V2 ToastStack", () => {
	it("renders title, severity dot and markdown detail", () => {
		render(<ToastStack />);
		act(() => pushToast("error", "contextMenu.failed", "插件 **Knowledge** 加载失败：`EACCES`"));

		const toast = screen.getByTestId("v2-toast");
		expect(toast.getAttribute("role")).toBe("alert");
		expect(toast.textContent).toContain("操作失败");
		expect(toast.querySelector(".v2-dot-error")).toBeTruthy();
		expect(toast.querySelector("strong")?.textContent).toBe("Knowledge");
		expect(toast.querySelector("code")?.textContent).toBe("EACCES");
	});

	it("dismisses on the close button", () => {
		render(<ToastStack />);
		act(() => pushToast("info", "contextMenu.renamed"));
		fireEvent.click(screen.getByRole("button", { name: "关闭" }));
		expect(screen.queryByTestId("v2-toast")).toBeNull();
	});
});
