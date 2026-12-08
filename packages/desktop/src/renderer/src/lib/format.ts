export interface FormatDurationOptions {
	pad?: boolean;
}

/** 紧凑时长：42s / 3m 05s / 1h 02m（`pad: false` 不补零） */
export function formatDuration(ms: number, options: FormatDurationOptions = {}): string {
	const pad = options.pad ?? true;
	const fmt = (n: number) => (pad ? String(n).padStart(2, "0") : String(n));
	const total = Math.floor(Math.max(0, ms) / 1000);
	if (total < 60) return `${total}s`;
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	return h > 0 ? `${h}h ${fmt(m)}m` : `${m}m ${fmt(s)}s`;
}

export interface TokenFormatOptions {
	kSuffix?: "k" | "K";
	millions?: boolean;
	millionDecimals?: number;
	roundAbove100k?: boolean;
	exactThousandsOnly?: boolean;
}

/** Token / 计数紧凑格式化，支持按调用场景选择后缀与精度。 */
export function formatTokenCount(value: number, options: TokenFormatOptions = {}): string {
	const {
		kSuffix = "k",
		millions = true,
		millionDecimals = 1,
		roundAbove100k = false,
		exactThousandsOnly = false,
	} = options;
	if (exactThousandsOnly) {
		return value >= 1000 && value % 1000 === 0 ? `${value / 1000}${kSuffix}` : String(value);
	}
	if (millions && value >= 1_000_000) return `${(value / 1_000_000).toFixed(millionDecimals)}M`;
	if (value >= 1_000)
		return `${(value / 1_000).toFixed(roundAbove100k && value >= 100_000 ? 0 : 1)}${kSuffix}`;
	return String(value);
}

/** 24 小时制时钟（`HH:MM`）；无效时间戳返回空串 */
export function formatClock(value: number | Date): string {
	const d = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(d.getTime())) return "";
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 剥离 Electron IPC 包装前缀（`Error invoking remote method 'x': [Error: ]`） */
export function stripIpcErrorPrefix(message: string): string {
	return message.replace(/^Error invoking remote method '[^']+':\s*/i, "").replace(/^Error:\s*/i, "");
}

const YAML_FRONTMATTER_RE = /^(?:\uFEFF)?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

/** 剥离 Markdown 开头 YAML frontmatter（`--- ... ---`），避免被解析器误渲染为 Setext 二级标题。 */
export function stripYamlFrontmatter(markdown: string): string {
	return markdown.replace(YAML_FRONTMATTER_RE, "").replace(/^(?:\r?\n)+/, "");
}

/** 统一错误文本提取：优先取 Error.message，空串时回退 fallback。 */
export function formatErrorMessage(error: unknown, fallback = ""): string {
	const raw =
		error instanceof Error ? error.message : typeof error === "string" ? error : String(error ?? "");
	const trimmed = raw.trim();
	return trimmed || fallback;
}

/** 提取错误文本并剥离 Electron IPC 包装前缀。 */
export function formatIpcError(error: unknown, fallback = ""): string {
	return stripIpcErrorPrefix(formatErrorMessage(error, fallback));
}

/** 提取路径末段文件名/目录名（兼容 POSIX `/` 与 Windows `\`，自动忽略末尾分隔符）。 */
export function basenameOf(filePath: string): string {
	const trimmed = filePath.replace(/[\\/]+$/, "");
	if (!trimmed) return filePath;
	return trimmed.split(/[\\/]/).at(-1) || trimmed;
}

/** 检查系统是否开启「减少动态效果」偏好（SSR / 测试环境安全降级为 false）。 */
export function prefersReducedMotion(): boolean {
	return (
		typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
	);
}
