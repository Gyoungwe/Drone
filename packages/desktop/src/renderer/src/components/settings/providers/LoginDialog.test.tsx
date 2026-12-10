// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLanguage, useI18nStore } from "../../../i18n";
import { useProviderLoginStore } from "../../../stores/provider-login";
import { LoginDialog } from "./LoginDialog";

beforeEach(async () => {
	await Promise.all([loadLanguage("zh"), loadLanguage("en")]);
	Object.defineProperty(window, "pi", {
		configurable: true,
		value: {
			cancelProviderLogin: vi.fn(),
			openExternal: vi.fn(),
		},
	});
	useI18nStore.setState({ language: "zh" });
	useProviderLoginStore.setState({ login: null });
});

afterEach(() => {
	cleanup();
	useProviderLoginStore.setState({ login: null });
});

describe("LoginDialog", () => {
	it("localizes Antigravity login errors, removes duplicate Esc badge, and auto-focuses primary close button", () => {
		useProviderLoginStore.setState({
			login: {
				loginId: "login-1",
				providerId: "antigravity-acp",
				providerName: "Google Antigravity (ACP)",
				loginKind: "oauth",
				error: "Antigravity did not save a Google login for this Pi profile",
			},
		});

		render(<LoginDialog />);

		const alert = screen.getByRole("alert");
		expect(alert.textContent).toBe(
			"登录失败：未在此配置下检测到已保存的 Google 登录凭证，请完成浏览器授权后重试",
		);
		expect(alert.textContent).not.toContain("Antigravity did not save");

		const dialog = screen.getByTestId("provider-login-dialog");
		const actionButton = dialog.querySelector<HTMLButtonElement>(".em-btn-primary");
		expect(actionButton?.textContent).toBe("关闭");
		expect(actionButton?.textContent).not.toContain("Esc");
		expect(document.activeElement).toBe(actionButton);
	});

	it("localizes statusLine, authUrl instructions, infoLinks, and prompt copy in zh and en", () => {
		useProviderLoginStore.setState({
			login: {
				loginId: "login-2",
				providerId: "antigravity-acp",
				providerName: "Google Antigravity (ACP)",
				loginKind: "oauth",
				statusLine: "Starting Antigravity Google login…",
				authUrl: {
					url: "https://accounts.google.com/o/oauth2/auth",
					instructions: "Open this URL in a browser on your local machine to finish signing in.",
				},
				infoLinks: [{ url: "https://accounts.google.com", label: "Google authorization" }],
				pendingPrompt: {
					promptId: "p-1",
					prompt: {
						type: "manual_code",
						message: "Paste the final localhost callback URL (or authorization code):",
					},
				},
			},
		});

		render(<LoginDialog />);

		expect(screen.getByRole("status").textContent).toContain("正在启动 Google Antigravity 登录授权…");
		expect(screen.getByText(/请在本机浏览器中打开上方链接完成 Google 授权/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Google 授权页面" })).toBeTruthy();
		expect(screen.getByLabelText("粘贴最终跳转的 localhost 回调链接（或授权码）：")).toBeTruthy();

		act(() => useI18nStore.setState({ language: "en" }));
		expect(screen.getByRole("status").textContent).toContain("Starting Antigravity Google login…");
	});
});
