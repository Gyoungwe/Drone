// @vitest-environment jsdom
import type { UiError } from "@drone/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { ErrorNote } from "./ErrorNote";

vi.stubGlobal("React", React);

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
});

afterEach(() => {
	cleanup();
});

describe("ErrorNote", () => {
	it("localizes raw runtime title into Chinese while preserving original text as effectiveDetail for copy", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText },
		});

		const error: UiError = {
			severity: "error",
			source: "llm",
			titleKey: "Antigravity did not save a Google login for this Pi profile",
			actions: ["copyDetail"],
			timestamp: Date.now(),
		};

		const { container } = render(<ErrorNote sessionId="s-1" cardId="e-1" error={error} />);

		expect(
			(container.querySelector(".error-card-title") ?? container.querySelector(".error-note-title"))
				?.textContent,
		).toBe("未在此配置下检测到已保存的 Google 登录凭证，请完成浏览器授权后重试");
		expect(container.querySelector(".error-note-detail")?.textContent).toBe(
			"Antigravity did not save a Google login for this Pi profile",
		);

		fireEvent.click(screen.getByRole("button", { name: /复制/ }));
		expect(writeText).toHaveBeenCalledWith("Antigravity did not save a Google login for this Pi profile");
	});

	it("preserves explicit error.detail unmodified when present", () => {
		const rawDetail = "HTTP 401 Unauthorized: invalid_api_key";
		const error: UiError = {
			severity: "error",
			source: "llm",
			titleKey: "error.title.llmAuth",
			detail: rawDetail,
			actions: ["copyDetail"],
			timestamp: Date.now(),
		};

		const { container } = render(<ErrorNote sessionId="s-1" cardId="e-2" error={error} />);
		expect(container.querySelector(".error-note-detail")?.textContent).toBe(rawDetail);
	});
});
