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
