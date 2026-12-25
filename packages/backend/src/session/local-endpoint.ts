export const CHARS_PER_TOKEN_ESTIMATE = 3.5;
export const SILENT_TRUNCATION_MIN_ESTIMATED_TOKENS = 6_000;
export const SILENT_TRUNCATION_RATIO = 0.5;

export interface SilentTruncationReport {
	estimatedInputTokens: number;
	reportedInputTokens: number;
	ratio: number;
	message: string;
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV6_MAPPED_HEX_RE = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;

type Ipv4Octets = readonly [number, number, number, number];

function parseIpv4Octets(host: string): Ipv4Octets | null {
	const match = IPV4_RE.exec(host);
	if (!match) return null;
	const a = Number.parseInt(match[1] ?? "", 10);
	const b = Number.parseInt(match[2] ?? "", 10);
	const c = Number.parseInt(match[3] ?? "", 10);
	const d = Number.parseInt(match[4] ?? "", 10);
	if (a > 255 || b > 255 || c > 255 || d > 255) return null;
	return [a, b, c, d];
}

function isLocalIpv4Octets([a, b]: Ipv4Octets): boolean {
	if (a === 127) return true; // Loopback 127.0.0.0/8
	if (a === 10) return true; // RFC1918 10.0.0.0/8 (incl. EasyTier 10.126.126.*)
	if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
	if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
	if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
	return false;
}

function isLocalIpv6Literal(host: string): boolean {
	if (host === "::1") return true;
	if (!host.startsWith("::ffff:")) return false;
	const mapped = host.slice("::ffff:".length);
	const dotted = parseIpv4Octets(mapped);
	if (dotted) return isLocalIpv4Octets(dotted);
	const hexMatch = IPV6_MAPPED_HEX_RE.exec(mapped);
	if (!hexMatch) return false;
	const hi = Number.parseInt(hexMatch[1] ?? "", 16);
	const lo = Number.parseInt(hexMatch[2] ?? "", 16);
	return isLocalIpv4Octets([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
}

/**
 * 严格解析 URL 判断是否为本地、局域网（RFC1918）、EasyTier（10.126.126.*）或 CGNAT 推理端点。
 * 拒绝任何伪装域名（如 127.0.0.1.evil.com、localhost.attacker.org）及非 http(s) 协议。
 */
export function isLocalInferenceEndpoint(baseUrl?: string | null): boolean {
	if (typeof baseUrl !== "string") return false;
	const trimmed = baseUrl.trim();
	if (!trimmed) return false;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return false;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
	const rawHost = parsed.hostname.toLowerCase();
	if (!rawHost) return false;
	if (rawHost === "localhost") return true;
	if (rawHost.startsWith("[") && rawHost.endsWith("]")) {
		return isLocalIpv6Literal(rawHost.slice(1, -1));
	}
	const octets = parseIpv4Octets(rawHost);
	return octets !== null && isLocalIpv4Octets(octets);
}

/** 按字符数估算输入 token（向上取整，3.5 字符约 1 token）。 */
export function estimateInputTokensFromChars(chars: number): number {
	if (!Number.isFinite(chars) || chars <= 0) return 0;
	return Math.ceil(chars / CHARS_PER_TOKEN_ESTIMATE);
}

function estimateContentChars(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let total = 0;
	for (const part of content) {
		if (typeof part === "string") {
			total += part.length;
			continue;
		}
		if (!part || typeof part !== "object") continue;
		const rec = part as Record<string, unknown>;
		if (rec.type === "image") continue;
		if (typeof rec.text === "string") total += rec.text.length;
		if (typeof rec.thinking === "string") total += rec.thinking.length;
		if (typeof rec.arguments === "string") total += rec.arguments.length;
		else if (rec.arguments && typeof rec.arguments === "object") {
			try {
				total += JSON.stringify(rec.arguments).length;
			} catch {
				/* ignore circular arguments */
			}
		}
	}
	return total;
}

/** 估算发送给模型的系统提示 + 历史消息总字符数（自动跳过当前刚结束的 assistant 消息与图片 base64）。 */
export function estimateContextChars(
	systemPrompt: string | undefined,
	messages: readonly unknown[] | undefined,
	excludeMessage?: unknown,
): number {
	let total = typeof systemPrompt === "string" ? systemPrompt.length : 0;
	if (!Array.isArray(messages)) return total;
	for (const msg of messages) {
		if (excludeMessage !== undefined && msg === excludeMessage) continue;
		if (!msg || typeof msg !== "object") continue;
		const rec = msg as Record<string, unknown>;
		total += estimateContentChars(rec.content);
	}
	return total;
}

/**
 * 检测静默上下文截断：发送前估算输入 token > 6,000 且响应回报 usage.input > 0 但低于估算值 50%。
 */
export function detectSilentContextTruncation(
	estimatedInputTokens: number,
	reportedInputTokens: number | undefined,
): SilentTruncationReport | null {
	if (
		!Number.isFinite(estimatedInputTokens) ||
		estimatedInputTokens <= SILENT_TRUNCATION_MIN_ESTIMATED_TOKENS
	) {
		return null;
	}
	if (
		typeof reportedInputTokens !== "number" ||
		!Number.isFinite(reportedInputTokens) ||
		reportedInputTokens <= 0
	) {
		return null;
	}
	if (reportedInputTokens >= estimatedInputTokens * SILENT_TRUNCATION_RATIO) {
		return null;
	}
	const ratio = reportedInputTokens / estimatedInputTokens;
	return {
		estimatedInputTokens,
		reportedInputTokens,
		ratio,
		message: `检测到疑似静默上下文截断：发送前估算约 ${estimatedInputTokens} tokens，但模型仅回报 ${reportedInputTokens} 输入 tokens（约 ${Math.round(ratio * 100)}%）。建议调大模型上下文窗口（如 Ollama 的 num_ctx）或运行 /compact 压缩上下文。`,
	};
}
