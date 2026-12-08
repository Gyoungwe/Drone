// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { pushToast, useToastsStore } from "../../stores/toasts";
import { ToastStack } from "./ToastStack";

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

	it("localizes extension notices and runtime error toasts in both Chinese and English", () => {
		render(<ToastStack />);
		act(() => {
			pushToast(
				"info",
				"toast.extensionNotification",
				"Inquiry recorded 2 host event(s) Drone did not publish.",
			);
			pushToast("error", "contextMenu.failed", "Antigravity did not save a Google login for this Pi profile");
		});
		const zhToasts = screen.getAllByTestId("v2-toast");
		expect(zhToasts[0]?.textContent).toContain("审计提示：发现 2 条并非由宿主发布的事件引用");
		expect(zhToasts[1]?.textContent).toContain(
			"未在此配置下检测到已保存的 Google 登录凭证，请完成浏览器授权后重试",
		);

		act(() => {
			useToastsStore.setState({ toasts: [] });
			useI18nStore.setState({ language: "en" });
			pushToast("info", "toast.extensionNotification", "能力索引：已跳过 2 个重复技能");
			pushToast("error", "contextMenu.failed", "未配置凭证");
		});
		const enToasts = screen.getAllByTestId("v2-toast");
		expect(enToasts[0]?.textContent).toContain("Skill index notice");
		expect(enToasts[0]?.textContent).toContain("Skipped 2 duplicate skills");
		expect(enToasts[1]?.textContent).toContain("Credentials not configured");
	});
});

describe("V2 ToastStack Top Layer", () => {
	it("uses popover=manual to promote to Top Layer, re-promote on new toast, and hide when empty", () => {
		const openSet = new WeakSet<Element>();
		const calls: string[] = [];
		const showPopover = vi.fn(function (this: HTMLElement) {
			calls.push("show");
			openSet.add(this);
		});
		const hidePopover = vi.fn(function (this: HTMLElement) {
			calls.push("hide");
			openSet.delete(this);
		});
		const origMatches = HTMLElement.prototype.matches;
		HTMLElement.prototype.showPopover = showPopover;
		HTMLElement.prototype.hidePopover = hidePopover;
		HTMLElement.prototype.matches = function (selector: string) {
			if (selector === ":popover-open") return openSet.has(this);
			return origMatches.call(this, selector);
		};

		try {
			const { container } = render(<ToastStack />);
			const host = container.querySelector(".v2-toasts");
			expect(host?.getAttribute("popover")).toBe("manual");
			expect(showPopover).not.toHaveBeenCalled();

			act(() => pushToast("info", "contextMenu.renamed"));
			expect(calls).toEqual(["show"]);

			act(() => pushToast("error", "contextMenu.failed", "boom"));
			expect(calls).toEqual(["show", "hide", "show"]);

			act(() => useToastsStore.setState({ toasts: [] }));
			expect(calls).toEqual(["show", "hide", "show", "hide"]);
		} finally {
			HTMLElement.prototype.matches = origMatches;
			// @ts-expect-error cleanup test stub
			delete HTMLElement.prototype.showPopover;
			// @ts-expect-error cleanup test stub
			delete HTMLElement.prototype.hidePopover;
		}
	});
});
