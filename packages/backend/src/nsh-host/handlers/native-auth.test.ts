import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import type { LoginEventPayload } from "@drone/shared";
import { expect, it, vi } from "vitest";
import type { NshHostContext, ProviderAuthInfo } from "../types";
import {
	authorize,
	buildNativePromptCommand,
	type NativePromptInput,
	nativePrompt,
	validateAuthorizationUrl,
} from "./native-auth";

it("passes visible: true for OAuth manual_code prompts while masking secret and API key prompts", async () => {
	const promptCalls: NativePromptInput[] = [];
	let onEvent: ((payload: LoginEventPayload) => void) | null = null;
	const respond = vi.fn();
	const saveApiKey = vi.fn(async () => undefined);

	const backend: NshHostContext["backend"] = {
		settings: { saveApiKey } as unknown as NonNullable<NshHostContext["backend"]["settings"]>,
		sessions: {
			onLoginEvent: (cb: (payload: LoginEventPayload) => void) => {
				onEvent = cb;
				return () => {
					onEvent = null;
				};
			},
		} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
		login: {
			startLogin: async (loginId: string) => {
				onEvent?.({
					loginId,
					kind: "prompt",
					promptId: "p-code",
					prompt: { type: "manual_code", message: "请粘贴回调链接" },
				});
				onEvent?.({
					loginId,
					kind: "prompt",
					promptId: "p-secret",
					prompt: { type: "secret", message: "请输入密钥" },
				});
				await new Promise((r) => setTimeout(r, 10));
				return { ok: true };
			},
			respond,
			cancel: vi.fn(),
		} as unknown as NonNullable<NshHostContext["backend"]["login"]>,
	};

	const oauthProvider: ProviderAuthInfo = {
		provider: "antigravity",
		label: "Google Antigravity",
		authKind: "oauth",
		connected: false,
	};
	await authorize(backend, oauthProvider, async (input) => {
		promptCalls.push(input);
		return "https://antigravity.google/oauth-callback?code=4/0A-demo";
	});

	expect(promptCalls[0]).toMatchObject({ visible: true });
	expect(promptCalls[1]).toMatchObject({ visible: false });
	expect(respond).toHaveBeenCalledWith(
		expect.any(String),
		"p-code",
		"https://antigravity.google/oauth-callback?code=4/0A-demo",
	);

	// API key remains masked (visible: false)
	promptCalls.length = 0;
	const apiKeyProvider: ProviderAuthInfo = {
		provider: "openai",
		label: "OpenAI",
		authKind: "api-key",
		connected: false,
	};
	await authorize(backend, apiKeyProvider, async (input) => {
		promptCalls.push(input);
		return "sk-demo-key";
	});
	expect(promptCalls[0]).toEqual({ message: "OpenAI · API Key", visible: false });
	expect(saveApiKey).toHaveBeenCalledWith("openai", "sk-demo-key");
});

it("uses Windows PowerShell STA + stdin JSON pipe on win32 and osascript on darwin", async () => {
	const winCmd = buildNativePromptCommand("win32");
	expect(winCmd.file).toContain("powershell.exe");
	expect(winCmd.args).toContain("-STA");
	expect(winCmd.windowsHide).toBe(true);
	const psScript = winCmd.args.at(-1) ?? "";
	expect(psScript).not.toContain("$input");
	expect(psScript).not.toContain("[Console]::InputEncoding");
	expect(psScript).not.toContain("[Console]::OutputEncoding");
	expect(psScript).toContain("OpenStandardInput()");
	expect(psScript).toContain("OpenStandardOutput()");
	expect(psScript).toContain("UTF8Encoding]::new($false)");
	expect(psScript).toContain("$payload");
	expect(psScript).toContain("EnableVisualStyles");
	expect(psScript).toContain("ShowInTaskbar=$true");
	expect(psScript).toContain("UseMnemonic=$false");
	expect(psScript).toContain("if (-not ('DroneNativeAuthWin32' -as [type]))");
	expect(psScript).toContain("DroneNativeAuthWin32");
	expect(psScript).toContain("ShowWindow($form.Handle,9)");
	expect(psScript).toContain("ShowWindow($form.Handle,5)");
	expect(psScript).toContain("SetForegroundWindow($form.Handle)");
	expect(psScript).toContain("Add_Shown");
	expect(psScript).toContain("$ctrl.Focus()");
	expect(psScript).toContain("if ($payload.notice) { exit 0 }");
	expect(psScript.indexOf("if ($payload.notice) { exit 0 }")).toBeLessThan(
		psScript.indexOf("if ($dialogResult -ne [System.Windows.Forms.DialogResult]::OK)"),
	);
	expect(psScript).not.toContain("MessageBox::Show");

	const macCmd = buildNativePromptCommand("darwin");
	expect(macCmd.file).toBe("/usr/bin/osascript");
	expect(macCmd.windowsHide).toBeUndefined();
});

it("sends dynamic URL and UTF-8 message only over stdin pipe and rejects unsafe URLs before spawn", async () => {
	let stdinCaptured = "";
	let capturedArgs: string[] = [];
	let capturedOpts: Record<string, unknown> = {};
	const fakeExec = vi.fn((_file, args, opts, cb) => {
		capturedArgs = [...(args as string[])];
		capturedOpts = { ...(opts as Record<string, unknown>) };
		const stdin = new PassThrough();
		stdin.on("data", (chunk: Buffer) => {
			stdinCaptured += chunk.toString("utf8");
		});
		stdin.on("end", () => {
			(cb as (err: Error | null, stdout: string) => void)(null, "4/0A-win-code\n");
		});
		return { stdin } as unknown as ChildProcess;
	});

	const testUrl = "https://accounts.google.com/o/oauth2/auth?response_type=code&scope=openid";
	const testMsg = "Google Antigravity · 请粘贴回调链接（含 & 参数）";
	const result = await nativePrompt(
		{
			url: testUrl,
			message: testMsg,
			visible: true,
		},
		undefined,
		"win32",
		fakeExec as unknown as typeof import("node:child_process").execFile,
	);
	expect(result).toBe("4/0A-win-code");
	expect(capturedOpts.windowsHide).toBe(true);
	expect(capturedArgs.join(" ")).not.toContain(testUrl);
	expect(capturedArgs.join(" ")).not.toContain(testMsg);
	expect(JSON.parse(stdinCaptured)).toEqual({
		url: testUrl,
		message: testMsg,
		visible: true,
	});

	// Unsafe URL must fail before spawning any child process
	fakeExec.mockClear();
	await expect(
		nativePrompt(
			{ url: "javascript:alert(1)", message: "bad" },
			undefined,
			"win32",
			fakeExec as unknown as typeof import("node:child_process").execFile,
		),
	).rejects.toThrow("Invalid authorization URL");
	expect(fakeExec).not.toHaveBeenCalled();
});

it("validates authorization URLs and rejects unsafe schemes or control characters", () => {
	expect(validateAuthorizationUrl("https://accounts.google.com/o/oauth2/auth")).toBe(
		"https://accounts.google.com/o/oauth2/auth",
	);
	expect(validateAuthorizationUrl("http://127.0.0.1:4317/callback")).toBe("http://127.0.0.1:4317/callback");
	for (const bad of [
		"http://evil.example/oauth",
		"http://localhost.evil.example/oauth",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"ms-msdt:/id%20PCWDiagnostic",
		"https://accounts.google.com/\r\ncalc.exe",
		"https://accounts.google.com/\tfoo",
		"https://accounts.google.com/\0foo",
		"https://accounts.google.com/\x1b[31m",
		"https://accounts.google.com/\x7f",
		"https://accounts.google.com/\u2028foo",
		"https://user:pass@accounts.google.com/o/oauth2/auth",
		"https://user@accounts.google.com/o/oauth2/auth",
		"https://:pass@accounts.google.com/o/oauth2/auth",
		`https://accounts.google.com/o/oauth2/auth?p=${"a".repeat(16_400)}`,
	]) {
		let caught: unknown;
		try {
			validateAuthorizationUrl(bad);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).message).toBe("Invalid authorization URL");
	}
});
