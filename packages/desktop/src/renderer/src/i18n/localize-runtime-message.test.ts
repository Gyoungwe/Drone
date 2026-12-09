import { describe, expect, it } from "vitest";
import { localizeRuntimeMessage } from "./localize-runtime-message";

describe("localizeRuntimeMessage — Antigravity & prefixes", () => {
	it("handles empty and whitespace-only strings safely", () => {
		expect(localizeRuntimeMessage("", "zh")).toBe("");
		expect(localizeRuntimeMessage("   ", "en")).toBe("");
		expect(localizeRuntimeMessage("Error:   ", "zh")).toBe("");
	});

	it("translates Antigravity ACP login, guidance, quota, and runtime errors into Chinese", () => {
		const cases: ReadonlyArray<readonly [string, string]> = [
			[
				"Antigravity did not save a Google login for this Pi profile",
				"未在此配置下检测到已保存的 Google 登录凭证，请完成浏览器授权后重试",
			],
			[
				"No saved Google login for this Pi profile. Run /login antigravity-acp.",
				"尚未登录 Google Antigravity，请在「系统设置 → 模型与提供商」中点击登录",
			],
			["Antigravity ACP did not advertise Google login", "当前 Antigravity ACP 服务未开放 Google 登录方式"],
			["Antigravity ACP logout is in progress", "正在退出 Antigravity 登录，请稍候再试"],
			[
				"Antigravity ACP stream ended without completing the response",
				"Antigravity 响应流意外中断，未完成本轮生成",
			],
			[
				"Antigravity ACP process exited with code 1 (SIGTERM)",
				"Antigravity 本地服务进程异常退出（code 1 (SIGTERM)）",
			],
			["Starting Antigravity Google login…", "正在启动 Google Antigravity 登录授权…"],
			["Preparing Antigravity ACP 1.5.2…", "正在准备 Google Antigravity 运行时 1.5.2…"],
			[
				"Downloading the Antigravity ACP server (this is a large download)…",
				"正在下载 Google Antigravity 运行时（文件较大，请稍候）…",
			],
			["Downloading Antigravity ACP: 40%", "正在下载 Google Antigravity 运行时：40%"],
			["Extracting the verified Antigravity ACP runtime…", "正在解压并校验 Google Antigravity 运行时…"],
			[
				"Starting the downloaded runtime for ACP validation…",
				"正在启动并校验已下载的 Google Antigravity 运行时…",
			],
			["Antigravity ACP 1.5.2 is ready.", "Google Antigravity 运行时 1.5.2 已就绪"],
			[
				"Verified signed runtime manifest for Antigravity ACP 1.5.2.",
				"已验证 Google Antigravity 1.5.2 签名清单",
			],
			["Verifying Gemini API key...", "正在校验 Gemini API 密钥…"],
			["Gemini API key is required", "请输入 Gemini API 密钥"],
			[
				"Paste the final localhost callback URL (or authorization code):",
				"粘贴最终跳转的 localhost 回调链接（或授权码）：",
			],
			["Google authorization", "Google 授权页面"],
			["Login cancelled", "登录已取消"],
			["Authentication cancelled", "登录已取消"],
		];
		for (const [input, expected] of cases) {
			expect(localizeRuntimeMessage(input, "zh")).toBe(expected);
		}
		expect(
			localizeRuntimeMessage("Open this URL in a browser on your local machine to continue.", "zh"),
		).toContain("请在本机浏览器中打开上方链接完成 Google 授权");
	});
});

describe("localizeRuntimeMessage — prefixes", () => {
	it("strips Error: and agent executor prefixes and localizes inner API key errors", () => {
		expect(
			localizeRuntimeMessage(
				"Error: ⚠ agent executor error: API key not valid. Please pass a valid API key.",
				"zh",
			),
		).toBe("API 密钥或登录凭证无效，请重新登录或检查密钥配置（HTTP 400）");
		expect(localizeRuntimeMessage("⚠ agent executor error: 429 RESOURCE_EXHAUSTED", "zh")).toBe(
			"请求过于频繁或额度已达上限（429），请稍后重试或切换模型",
		);
		expect(localizeRuntimeMessage("⚠ agent executor error: custom diagnostic 778", "zh")).toBe(
			"custom diagnostic 778",
		);
		expect(localizeRuntimeMessage("⚠ error: 429 Too Many Requests", "zh")).toBe(
			"请求过于频繁或额度已达上限（429），请稍后重试或切换模型",
		);
		expect(localizeRuntimeMessage("Error 400, API_KEY_INVALID", "zh")).toBe(
			"API 密钥或登录凭证无效，请重新登录或检查密钥配置（HTTP 400）",
		);
	});
});

describe("localizeRuntimeMessage — extensions & generic errors", () => {
	it("translates Antigravity and built-in extension notices in Chinese", () => {
		const cases: ReadonlyArray<readonly [string, string]> = [
			["Installed verified Antigravity ACP 1.4.2", "已安装并验证 Antigravity ACP 1.4.2"],
			["Updated Antigravity ACP to 1.5.0", "已更新 Antigravity ACP to 1.5.0"],
			["Cleared this Pi profile's Google login.", "已清除当前配置的 Google 登录凭证"],
			["Antigravity quota: 80% remaining", "Antigravity 配额：80% remaining"],
			[
				"This Antigravity permission request is missing, expired, or already used",
				"该 Antigravity 权限请求不存在、已过期或已使用",
			],
			[
				"Inquiry recorded 3 host event(s) Drone did not publish.",
				"审计提示：发现 3 条并非由宿主发布的事件引用",
			],
			["pi-knowledge: failed to write note to vault", "知识库扩展：写入知识库笔记失败"],
			[
				"Tool mcp_playwright failed: timed out",
				"工具 mcp_playwright 调用失败：网络连接超时，请检查网络或代理设置后重试",
			],
		];
		for (const [input, expected] of cases) {
			expect(localizeRuntimeMessage(input, "zh")).toBe(expected);
		}
	});

	it("translates generic HTTP, network, abort, mobile, and trust errors into Chinese", () => {
		const cases: ReadonlyArray<readonly [string, string]> = [
			["401 Unauthorized", "身份验证失败（401）：请检查 API 密钥或重新登录"],
			["403 Forbidden: permission denied", "访问被拒绝（403）：当前账号或密钥无权调用该资源"],
			["Model gemini-4-neon not found", "未找到请求的模型「gemini-4-neon」或接口地址（404）"],
			["404 model_not_found", "未找到请求的模型或接口地址（404）"],
			["HTTP 429 Too Many Requests", "请求过于频繁或额度已达上限（429），请稍后重试或切换模型"],
			["503 Service Unavailable", "模型服务暂时不可用或过载（503），请稍后重试"],
			["500 Internal Server Error", "模型服务暂时不可用或过载（500），请稍后重试"],
			["502 Bad Gateway", "无法连接到模型主机或网关转发失败（502），请检查目标主机服务与代理设置"],
			["504 Gateway Timeout", "网关等待模型主机响应超时（504），请检查目标主机负载或网络连接"],
			[
				"Connect Timeout Error (attempted address: 10.126.126.5:8080, elapsed 10s)",
				"连接模型主机 10.126.126.5:8080 超时，请检查主机服务或内网/代理设置",
			],
			[
				"502 Bad Gateway: dial tcp 10.126.126.5:8080: connection refused",
				"无法连接到模型主机 10.126.126.5:8080（连接被拒绝）",
			],
			["terminated: other side closed (UND_ERR_SOCKET)", "网络连接被远端中断，请点击重试"],
			["connect ECONNREFUSED 127.0.0.1:4317", "无法连接到模型主机 127.0.0.1:4317（连接被拒绝）"],
			["ECONNREFUSED", "无法连接到目标服务（连接被拒绝）"],
			["HeadersTimeoutError: request timed out", "网络连接超时，请检查网络或代理设置后重试"],
			["getaddrinfo ENOTFOUND api.example.com", "无法解析服务器域名，请检查网络连接"],
			["TypeError: fetch failed", "网络请求失败，请检查网络连接或服务地址"],
			["This operation was aborted", "操作已取消或已中断"],
			['Channel "settings:save" is restricted to the desktop host', "当前移动端权限模式不支持该操作"],
			["Untrusted project directory: /tmp/demo", "当前工作目录尚未受信任，请先确认信任该项目"],
		];
		for (const [input, expected] of cases) {
			expect(localizeRuntimeMessage(input, "zh")).toBe(expected);
		}
	});
});

describe("localizeRuntimeMessage — host:port sanitization", () => {
	it("strips URL userinfo/query secrets and preserves sanitized host:port on timeout, 502, and 504", () => {
		const cases: ReadonlyArray<readonly [string, string]> = [
			[
				"Connect Timeout Error: https://alice.smith:12345secret@10.126.126.5:8080/v1?api_key=sk-secret",
				"连接模型主机 10.126.126.5:8080 超时，请检查主机服务或内网/代理设置",
			],
			[
				"502 Bad Gateway (https://admin:pass@10.126.126.5:8080/v1?token=abc)",
				"无法连接到模型主机 10.126.126.5:8080 或网关转发失败（502），请检查目标主机服务与代理设置",
			],
			[
				"504 Gateway Timeout (attempted address: 10.126.126.5:8080)",
				"网关等待模型主机 10.126.126.5:8080 响应超时（504），请检查目标主机负载或网络连接",
			],
		];
		for (const [input, expected] of cases) {
			const localized = localizeRuntimeMessage(input, "zh");
			expect(localized).toBe(expected);
			expect(localized).not.toContain("secret");
			expect(localized).not.toContain("pass");
			expect(localized).not.toContain("token");
		}
	});
});

describe("localizeRuntimeMessage — zh to en & idempotency", () => {
	it("translates hardcoded Chinese backend and skill index messages into English", () => {
		const cases: ReadonlyArray<readonly [string, string]> = [
			["未配置凭证", "Credentials not configured"],
			["该 provider 下没有可用模型", "No models available for this provider"],
			["连接测试超时（15 秒）", "Connection test timed out (15s)"],
			["模型请求已中断", "Model request aborted"],
			["模型请求失败", "Model request failed"],
			[
				"未检测到 Google Antigravity 登录状态，请点击「重新登录」完成授权",
				"No Google Antigravity login detected. Please click Sign in again.",
			],
			["能力索引：已跳过 1 个重复技能", "Capability index: Skipped 1 duplicate skill"],
			["发现 2 个缺失依赖", "Found 2 missing dependencies"],
			["无法解析的工具条目", "Unable to parse tool entry"],
			["模型未返回有效内容", "Model returned no valid content"],
			["使用 Google 账号登录", "Sign in with Google"],
			["Antigravity Gemini API 密钥", "Antigravity Gemini API key"],
			["本机已登录 (u@example.com)", "Signed in locally (u@example.com)"],
			["本机 Antigravity 登录", "Local Antigravity login"],
		];
		for (const [input, expected] of cases) {
			expect(localizeRuntimeMessage(input, "en")).toBe(expected);
		}
		expect(localizeRuntimeMessage("Sign in with Google", "zh")).toBe("使用 Google 账号登录");
		expect(localizeRuntimeMessage("Antigravity Gemini API key", "zh")).toBe("Antigravity Gemini API 密钥");
		expect(localizeRuntimeMessage("File exceeds 500 MB limit", "zh")).toBe("File exceeds 500 MB limit");
	});

	it("is idempotent across repeated invocations in both languages", () => {
		const samples = [
			"Antigravity did not save a Google login for this Pi profile",
			"401 Unauthorized",
			"未配置凭证",
			"能力索引：已跳过 1 个重复技能",
			"Inquiry recorded 2 host event(s) Drone did not publish.",
			"Model gemini-4-neon not found",
			"Updated Antigravity ACP 404",
			"Model is no longer available: gpt-404",
			"Sign in with Google",
			"本机已登录 (u@example.com)",
			"Preparing Antigravity ACP 1.5.2…",
			"Downloading Antigravity ACP: 40%",
			"Antigravity ACP 1.5.2 is ready.",
			"Connect Timeout Error (attempted address: 10.126.126.5:8080, elapsed 10s)",
			"Connect Timeout Error: https://alice.smith:12345secret@10.126.126.5:8080/v1?api_key=sk-secret",
			"502 Bad Gateway: dial tcp 10.126.126.5:8080: connection refused",
			"502 Bad Gateway (https://admin:pass@10.126.126.5:8080/v1?token=abc)",
			"504 Gateway Timeout (attempted address: 10.126.126.5:8080)",
			"504 Gateway Timeout",
			"503 Service Unavailable",
		];
		for (const sample of samples) {
			for (const lang of ["zh", "en"] as const) {
				const once = localizeRuntimeMessage(sample, lang);
				expect(localizeRuntimeMessage(once, lang)).toBe(once);
			}
		}
	});
});
