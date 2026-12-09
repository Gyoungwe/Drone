export interface MessageRule {
	readonly pattern: RegExp;
	readonly replace: (match: RegExpExecArray) => string;
}

const plural = (n: string, singular: string, pluralForm: string) => (n === "1" ? singular : pluralForm);

const URL_CANDIDATE_RE = /https?:\/\/[^\s)\]"'<>]+/i;
const HOST_PORT_RE =
	/(?:attempted address:\s*|dial tcp\s+|\b(?:ECONNREFUSED|ETIMEDOUT)\s+)(\[[0-9a-fA-F:]+\]:\d{1,5}|(?:[A-Za-z0-9-]+\.)+[A-Za-z0-9-]+:\d{1,5}|localhost:\d{1,5})(?=$|[\s/:),\]'"?#])/i;

function extractHostPort(input: string | undefined): string | null {
	if (!input) return null;
	const urlMatch = URL_CANDIDATE_RE.exec(input)?.[0]?.replace(/[.,;:!?]+$/u, "");
	if (urlMatch && URL.canParse(urlMatch)) {
		const host = new URL(urlMatch).host;
		if (host) return host;
	}
	return HOST_PORT_RE.exec(input)?.[1] ?? null;
}

/** Antigravity ACP 登录、引导、配额与运行期提示/报错（en -> zh） */
export const ANTIGRAVITY_EN_TO_ZH: readonly MessageRule[] = [
	{
		pattern: /Antigravity did not save a Google login for this Pi profile\.?/i,
		replace: () => "未在此配置下检测到已保存的 Google 登录凭证，请完成浏览器授权后重试",
	},
	{
		pattern:
			/(?:No saved Google login for this Pi profile\.?\s*Run \/login antigravity-acp\.?|Sign in with \/login antigravity-acp[^\n]*)/i,
		replace: () => "尚未登录 Google Antigravity，请在「系统设置 → 模型与提供商」中点击登录",
	},
	{
		pattern: /Antigravity ACP did not advertise Google login\.?/i,
		replace: () => "当前 Antigravity ACP 服务未开放 Google 登录方式",
	},
	{
		pattern: /Antigravity ACP logout is in progress\.?/i,
		replace: () => "正在退出 Antigravity 登录，请稍候再试",
	},
	{
		pattern: /Antigravity ACP stream ended without completing the response\.?/i,
		replace: () => "Antigravity 响应流意外中断，未完成本轮生成",
	},
	{
		pattern: /Antigravity ACP process exited with\s+(.+?)\.?$/i,
		replace: (m) => `Antigravity 本地服务进程异常退出（${m[1]?.trim() ?? ""}）`,
	},
	{
		pattern: /^Starting Antigravity Google login(?:\.\.\.|…)?$/i,
		replace: () => "正在启动 Google Antigravity 登录授权…",
	},
	{
		pattern: /^Preparing Antigravity ACP(?:\s+(.+?))?(?:\.\.\.|…)?$/i,
		replace: (m) =>
			m[1] ? `正在准备 Google Antigravity 运行时 ${m[1].trim()}…` : "正在准备 Google Antigravity 运行时…",
	},
	{
		pattern: /^Downloading the Antigravity ACP server(?:\s*\([^)]*\))?(?:\.\.\.|…)?$/i,
		replace: () => "正在下载 Google Antigravity 运行时（文件较大，请稍候）…",
	},
	{
		pattern: /^Downloading Antigravity ACP:\s*(\d+%)\.?$/i,
		replace: (m) => `正在下载 Google Antigravity 运行时：${m[1] ?? ""}`,
	},
	{
		pattern: /^Extracting the verified Antigravity ACP runtime(?:\.\.\.|…)?$/i,
		replace: () => "正在解压并校验 Google Antigravity 运行时…",
	},
	{
		pattern: /^Starting the downloaded runtime for ACP validation(?:\.\.\.|…)?$/i,
		replace: () => "正在启动并校验已下载的 Google Antigravity 运行时…",
	},
	{
		pattern: /^Antigravity ACP(?:\s+(.+?))?\s+is ready\.?$/i,
		replace: (m) =>
			m[1] ? `Google Antigravity 运行时 ${m[1].trim()} 已就绪` : "Google Antigravity 运行时已就绪",
	},
	{
		pattern: /^Verified signed runtime manifest for Antigravity ACP(?:\s+(.+?))?\.?$/i,
		replace: (m) =>
			m[1] ? `已验证 Google Antigravity ${m[1].trim()} 签名清单` : "已验证 Google Antigravity 签名清单",
	},
	{
		pattern: /^Verifying Gemini API key(?:\.\.\.|…)?$/i,
		replace: () => "正在校验 Gemini API 密钥…",
	},
	{
		pattern: /^Gemini API key is required\.?$/i,
		replace: () => "请输入 Gemini API 密钥",
	},
	{
		pattern: /Open this URL in a browser on your local machine[\s\S]*/i,
		replace: () =>
			"请在本机浏览器中打开上方链接完成 Google 授权；若跳转 localhost 后页面无法加载，请复制浏览器地址栏中的完整回调链接粘贴到下方。",
	},
	{
		pattern: /^Paste the final localhost callback URL \(or authorization code\):?$/i,
		replace: () => "粘贴最终跳转的 localhost 回调链接（或授权码）：",
	},
	{
		pattern: /^Google authorization$/i,
		replace: () => "Google 授权页面",
	},
	{
		pattern: /^(?:Login|Authentication) cancelled\.?$/i,
		replace: () => "登录已取消",
	},
	{
		pattern: /API key not valid(?:\.?\s*Please pass a valid API key\.?)?|\bAPI_KEY_INVALID\b/i,
		replace: () => "API 密钥或登录凭证无效，请重新登录或检查密钥配置（HTTP 400）",
	},
	{
		pattern: /^Sign in with\s+(.+?)\.?$/i,
		replace: (m) => `使用 ${m[1]?.trim() ?? ""} 账号登录`,
	},
	{
		pattern: /^Antigravity Gemini API key\.?$/i,
		replace: () => "Antigravity Gemini API 密钥",
	},
	{
		pattern: /^Gemini API key\.?$/i,
		replace: () => "Gemini API 密钥",
	},
	{
		pattern: /^Installed verified Antigravity ACP(?:\s+(.+?))?\.?$/i,
		replace: (m) => (m[1] ? `已安装并验证 Antigravity ACP ${m[1].trim()}` : "已安装并验证 Antigravity ACP"),
	},
	{
		pattern: /^Updated Antigravity ACP(?:\s+(.+?))?\.?$/i,
		replace: (m) => (m[1] ? `已更新 Antigravity ACP ${m[1].trim()}` : "已更新 Antigravity ACP"),
	},
	{
		pattern: /^Cleared this Pi profile's Google login\.?$/i,
		replace: () => "已清除当前配置的 Google 登录凭证",
	},
	{
		pattern: /^Antigravity quota:\s*(.+)$/i,
		replace: (m) => `Antigravity 配额：${m[1]?.trim() ?? ""}`,
	},
	{
		pattern: /This Antigravity permission request is missing, expired, or already used\.?/i,
		replace: () => "该 Antigravity 权限请求不存在、已过期或已使用",
	},
];

/** 内置扩展通知（en -> zh） */
export const EXTENSION_EN_TO_ZH: readonly MessageRule[] = [
	{
		pattern: /^Inquiry recorded (\d+) host event\(s\) Drone did not publish\.?$/i,
		replace: (m) => `审计提示：发现 ${m[1] ?? "0"} 条并非由宿主发布的事件引用`,
	},
	{
		pattern: /^Knowledge Vault index refreshed\.?$/i,
		replace: () => "知识库索引已刷新",
	},
	{
		pattern: /^Loaded (\d+) skills? from (.+?)\.?$/i,
		replace: (m) => `已从 ${m[2]?.trim() ?? ""} 加载 ${m[1] ?? "0"} 个技能`,
	},
	{
		pattern: /^Model is no longer available:\s*(.+)$/i,
		replace: (m) => `模型已不可用：${m[1]?.trim() ?? ""}`,
	},
	{
		pattern: /^Model is no longer available\.?$/i,
		replace: () => "当前模型已不可用",
	},
	{
		pattern: /^Could not switch model to\s+(.+?)\.?$/i,
		replace: (m) => `无法切换模型至 ${m[1]?.trim() ?? ""}`,
	},
	{
		pattern: /^Could not switch model\.?$/i,
		replace: () => "无法切换模型",
	},
	{
		pattern: /^pi-knowledge:\s*failed to write note to vault\.?$/i,
		replace: () => "知识库扩展：写入知识库笔记失败",
	},
	{
		pattern: /^Ignored settings \(details in ([^)]+)\)$/i,
		replace: (m) => `已忽略冗余配置（详见 ${m[1]?.trim() ?? ""}）`,
	},
	{
		pattern: /^Skipped (\d+) duplicate skills?\.?$/i,
		replace: (m) => `已跳过 ${m[1] ?? "0"} 个重复技能`,
	},
	{
		pattern: /^Found (\d+) missing dependenc(?:y|ies)\.?$/i,
		replace: (m) => `发现 ${m[1] ?? "0"} 个缺失依赖`,
	},
	{
		pattern: /^Unable to parse tool entry(?::\s*(.+))?\.?$/i,
		replace: (m) => (m[1] ? `无法解析的工具条目：${m[1].trim()}` : "无法解析的工具条目"),
	},
];

/** 通用网络、HTTP、模型、权限与移动端网关错误（en -> zh） */
export const GENERIC_EN_TO_ZH: readonly MessageRule[] = [
	{
		pattern: /Channel "[^"]+" is restricted to the desktop host|not allowed on mobile/i,
		replace: () => "当前移动端权限模式不支持该操作",
	},
	{
		pattern: /Untrusted project directory/i,
		replace: () => "当前工作目录尚未受信任，请先确认信任该项目",
	},
	{
		pattern:
			/\b401\b(?!\s*(?:ms|s|sec|bytes?|kb|mb|gb|lines?|rows?|tokens?|chars?|items?)\b)|\bUnauthorized\b|Invalid API key|authentication failed/i,
		replace: () => "身份验证失败（401）：请检查 API 密钥或重新登录",
	},
	{
		pattern:
			/\b403\b(?!\s*(?:ms|s|sec|bytes?|kb|mb|gb|lines?|rows?|tokens?|chars?|items?)\b)|\bForbidden\b|permission denied/i,
		replace: () => "访问被拒绝（403）：当前账号或密钥无权调用该资源",
	},
	{
		pattern: /\bModel\s+["'`]?([A-Za-z0-9._:/-]+)["'`]?\s+not found\b/i,
		replace: (m) => `未找到请求的模型「${m[1] ?? ""}」或接口地址（404）`,
	},
	{
		pattern:
			/\b404\b(?!\s*(?:ms|s|sec|bytes?|kb|mb|gb|lines?|rows?|tokens?|chars?|items?)\b)|\bmodel_not_found\b/i,
		replace: () => "未找到请求的模型或接口地址（404）",
	},
	{
		pattern:
			/\b429\b(?!\s*(?:ms|s|sec|bytes?|kb|mb|gb|lines?|rows?|tokens?|chars?|items?)\b)|Too Many Requests|rate limit|quota exceeded|RESOURCE_EXHAUSTED/i,
		replace: () => "请求过于频繁或额度已达上限（429），请稍后重试或切换模型",
	},
	{
		pattern: /\bECONNREFUSED\b|connection refused/i,
		replace: (m) => {
			const target = extractHostPort(m.input);
			return target ? `无法连接到模型主机 ${target}（连接被拒绝）` : "无法连接到目标服务（连接被拒绝）";
		},
	},
	{
		pattern:
			/\bETIMEDOUT\b|HeadersTimeoutError|ConnectTimeoutError|Connect Timeout|UND_ERR_CONNECT_TIMEOUT|\btimed out\b/i,
		replace: (m) => {
			const target = extractHostPort(m.input);
			return target
				? `连接模型主机 ${target} 超时，请检查主机服务或内网/代理设置`
				: "网络连接超时，请检查网络或代理设置后重试";
		},
	},
	{
		pattern: /\bENOTFOUND\b|\bEAI_AGAIN\b/i,
		replace: () => "无法解析服务器域名，请检查网络连接",
	},
	{
		pattern: /\b502\b(?!\s*(?:ms|s|sec|bytes?|kb|mb|gb|lines?|rows?|tokens?|chars?|items?)\b)|Bad Gateway/i,
		replace: (m) => {
			const t = extractHostPort(m.input);
			return `无法连接到模型主机${t ? ` ${t} ` : ""}或网关转发失败（502），请检查目标主机服务与代理设置`;
		},
	},
	{
		pattern:
			/\b504\b(?!\s*(?:ms|s|sec|bytes?|kb|mb|gb|lines?|rows?|tokens?|chars?|items?)\b)|Gateway Timeout/i,
		replace: (m) => {
			const t = extractHostPort(m.input);
			return `网关等待模型主机${t ? ` ${t} ` : ""}响应超时（504），请检查目标主机负载或网络连接`;
		},
	},
	{
		pattern: /\b(500|503)\b(?!\s*(?:ms|s|sec|bytes?|kb|mb|gb|lines?|rows?|tokens?|chars?|items?)\b)/i,
		replace: (m) => `模型服务暂时不可用或过载（${m[1] ?? "503"}），请稍后重试`,
	},
	{
		pattern: /\boverloaded\b|Service Unavailable/i,
		replace: () => "模型服务暂时不可用或过载，请稍后重试",
	},
	{
		pattern: /terminated:\s*other side closed|UND_ERR_SOCKET|socket hang up|\bECONNRESET\b/i,
		replace: () => "网络连接被远端中断，请点击重试",
	},
	{
		pattern: /\bfetch failed\b/i,
		replace: () => "网络请求失败，请检查网络连接或服务地址",
	},
	{
		pattern: /Request aborted|This operation was aborted|\bAbortError\b/i,
		replace: () => "操作已取消或已中断",
	},
];

/** 后端/扩展硬编码中文提示与报错（zh -> en） */
export const ZH_TO_EN_RULES: readonly MessageRule[] = [
	{
		pattern: /^未配置凭证[。.]?$/,
		replace: () => "Credentials not configured",
	},
	{
		pattern: /^该 provider 下没有可用模型[。.]?$/,
		replace: () => "No models available for this provider",
	},
	{
		pattern: /^连接测试超时（(\d+)\s*秒）[。.]?$/,
		replace: (m) => `Connection test timed out (${m[1] ?? "15"}s)`,
	},
	{
		pattern: /^模型请求已中断[。.]?$/,
		replace: () => "Model request aborted",
	},
	{
		pattern: /^模型请求失败[。.]?$/,
		replace: () => "Model request failed",
	},
	{
		pattern: /^未检测到 Google Antigravity 登录状态，请点击「重新登录」完成授权[。.]?$/,
		replace: () => "No Google Antigravity login detected. Please click Sign in again.",
	},
	{
		pattern: /^未在此配置下检测到已保存的 Google 登录凭证，请完成浏览器授权后重试[。.]?$/,
		replace: () => "No saved Google login found for this profile. Complete browser sign-in and try again.",
	},
	{
		pattern: /^尚未登录 Google Antigravity，请在「系统设置 → 模型与提供商」中点击登录[。.]?$/,
		replace: () => "Not signed in to Google Antigravity. Sign in under Settings → Models & Providers.",
	},
	{
		pattern: /^已跳过\s*(\d+)\s*个重复技能[。.]?$/,
		replace: (m) => `Skipped ${m[1] ?? "0"} duplicate ${plural(m[1] ?? "0", "skill", "skills")}`,
	},
	{
		pattern: /^发现\s*(\d+)\s*个缺失依赖[。.]?$/,
		replace: (m) => `Found ${m[1] ?? "0"} missing ${plural(m[1] ?? "0", "dependency", "dependencies")}`,
	},
	{
		pattern: /^无法解析的工具条目(?:[：:]\s*(.+))?$/,
		replace: (m) => (m[1] ? `Unable to parse tool entry: ${m[1].trim()}` : "Unable to parse tool entry"),
	},
	{
		pattern: /^审计提示：发现\s*(\d+)\s*条并非由宿主发布的事件引用[。.]?$/,
		replace: (m) =>
			`Audit notice: found ${m[1] ?? "0"} event ${plural(m[1] ?? "0", "reference", "references")} not published by the host.`,
	},
	{
		pattern: /^操作已取消或已中断[。.]?$/,
		replace: () => "Operation cancelled or aborted",
	},
	{
		pattern: /^当前工作目录尚未受信任，请先确认信任该项目[。.]?$/,
		replace: () => "Current workspace directory is not trusted yet. Please trust this project first.",
	},
	{
		pattern: /^当前移动端权限模式不支持该操作[。.]?$/,
		replace: () => "This action is not allowed in the current mobile permission mode.",
	},
	{
		pattern: /^身份验证失败（401）：请检查 API 密钥或重新登录[。.]?$/,
		replace: () => "Authentication failed (401): check your API key or sign in again.",
	},
	{
		pattern: /^访问被拒绝（403）：当前账号或密钥无权调用该资源[。.]?$/,
		replace: () => "Access denied (403): your account or key does not have permission.",
	},
	{
		pattern: /^请求过于频繁或额度已达上限（429），请稍后重试或切换模型[。.]?$/,
		replace: () => "Rate limit or quota exceeded (429). Try again later or switch models.",
	},
	{
		pattern: /^网络连接超时，请检查网络或代理设置后重试[。.]?$/,
		replace: () => "Network connection timed out. Check your network or proxy settings and retry.",
	},
	{
		pattern: /^模型未返回有效内容[。.]?$/,
		replace: () => "Model returned no valid content",
	},
	{
		pattern: /^使用\s+(.+?)\s+账号登录[。.]?$/,
		replace: (m) => `Sign in with ${m[1]?.trim() ?? ""}`,
	},
	{
		pattern: /^Antigravity Gemini API 密钥[。.]?$/,
		replace: () => "Antigravity Gemini API key",
	},
	{
		pattern: /^Gemini API 密钥[。.]?$/,
		replace: () => "Gemini API key",
	},
	{
		pattern: /^本机已登录\s*\(([^)]+)\)[。.]?$/,
		replace: (m) => `Signed in locally (${m[1]?.trim() ?? ""})`,
	},
	{
		pattern: /^本机 Antigravity 登录[。.]?$/,
		replace: () => "Local Antigravity login",
	},
];
