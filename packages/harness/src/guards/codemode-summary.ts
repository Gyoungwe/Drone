import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactRecall } from "../recall/index.ts";

export const CODEMODE_TEXT_LIMIT = 8_000;
const MAX_FAILURE_ITEMS = 12;
const MAX_ERROR_LINES = 24;
const HEAD_BUDGET = 2_200;
const TAIL_BUDGET = 1_800;

const ERROR_LINE_RE =
	/(?:error|exception|traceback|failed|timeout|timed out|typeerror|referenceerror|syntaxerror|permission denied|not found|invalid|errno|rejected|aborted)/iu;

export interface CodemodeFailureItem {
	index: number;
	tool: string;
	error: string;
}

export interface CodemodeCallsSummary {
	total: number;
	ok: number;
	failed: number;
	cancelled: number;
	failures: CodemodeFailureItem[];
}

export interface CodemodeGovernanceResult {
	modified: boolean;
	content?: Array<{ type: "text"; text: string } | Record<string, unknown>>;
	details?: Record<string, unknown>;
	summary?: CodemodeCallsSummary;
	truncated: boolean;
	fullOutputPath?: string;
}

export interface CodemodeGovernanceOptions {
	textLimit?: number;
	spillDir?: string;
	sessionId?: string;
}

export function isCodemodeTool(toolName: string): boolean {
	return toolName === "codemode" || toolName === "pi_codemode";
}

function readCallsArray(details: unknown): unknown[] | undefined {
	if (!details || typeof details !== "object") return undefined;
	const rec = details as Record<string, unknown>;
	if (Array.isArray(rec.calls)) return rec.calls;
	if (Array.isArray(rec.nestedCalls)) return rec.nestedCalls;
	return undefined;
}

function compactError(value: unknown, limit = 180): string {
	let raw = "";
	if (typeof value === "string") raw = value;
	else if (value && typeof value === "object") {
		const msg = (value as { message?: unknown }).message;
		raw = typeof msg === "string" ? msg : JSON.stringify(value);
	}
	const clean = redactRecall(raw.replaceAll(/\s+/gu, " ").trim());
	return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

/** Extracts ok / failed / cancelled counts and failure digests from `details.calls`. */
export function summarizeCodemodeCalls(details: unknown): CodemodeCallsSummary | undefined {
	const calls = readCallsArray(details);
	if (!calls || calls.length === 0) return undefined;
	let ok = 0;
	let failed = 0;
	let cancelled = 0;
	const failures: CodemodeFailureItem[] = [];
	for (let i = 0; i < calls.length; i += 1) {
		const item = calls[i];
		if (!item || typeof item !== "object") {
			ok += 1;
			continue;
		}
		const rec = item as Record<string, unknown>;
		const status = typeof rec.status === "string" ? rec.status.toLowerCase() : "";
		const tool =
			typeof rec.tool === "string"
				? rec.tool
				: typeof rec.toolName === "string"
					? rec.toolName
					: typeof rec.name === "string"
						? rec.name
						: `call#${i + 1}`;
		if (status === "cancelled" || status === "canceled" || rec.cancelled === true || rec.aborted === true) {
			cancelled += 1;
			continue;
		}
		const hasError =
			status === "error" ||
			status === "failed" ||
			rec.ok === false ||
			rec.isError === true ||
			(rec.error !== undefined && rec.error !== null && rec.error !== false && rec.error !== "");
		if (hasError) {
			failed += 1;
			if (failures.length < MAX_FAILURE_ITEMS) {
				failures.push({
					index: i + 1,
					tool,
					error: compactError(rec.error ?? rec.message ?? rec.stderr ?? "nested call failed"),
				});
			}
			continue;
		}
		ok += 1;
	}
	return { total: calls.length, ok, failed, cancelled, failures };
}

export function formatCodemodeCallStats(summary: CodemodeCallsSummary): string {
	const counts = [`${summary.ok} 成功`, `${summary.failed} 失败`];
	if (summary.cancelled > 0) counts.push(`${summary.cancelled} 取消`);
	const header = `嵌套调用: ${counts.join(" / ")}（共 ${summary.total} 项）`;
	if (summary.failures.length === 0) return header;
	const details = summary.failures.map((f) => `- #${f.index} ${f.tool}: ${f.error}`);
	if (summary.failed > summary.failures.length) {
		details.push(`- … 另有 ${summary.failed - summary.failures.length} 项失败未展开`);
	}
	return [header, ...details].join("\n");
}

function extractTextBlocks(content: unknown): { text: string; nonTextBlocks: Record<string, unknown>[] } {
	if (typeof content === "string") return { text: content, nonTextBlocks: [] };
	if (!Array.isArray(content)) return { text: "", nonTextBlocks: [] };
	const texts: string[] = [];
	const nonTextBlocks: Record<string, unknown>[] = [];
	for (const block of content) {
		if (
			block &&
			typeof block === "object" &&
			(block as { type?: unknown }).type === "text" &&
			typeof (block as { text?: unknown }).text === "string"
		) {
			texts.push((block as { text: string }).text);
		} else if (block && typeof block === "object") {
			nonTextBlocks.push(block as Record<string, unknown>);
		}
	}
	return { text: texts.join("\n"), nonTextBlocks };
}

function existingFullOutputPath(details: unknown): string | undefined {
	if (!details || typeof details !== "object") return undefined;
	const raw = (details as { fullOutputPath?: unknown }).fullOutputPath;
	return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function spillLargeOutput(text: string, options: CodemodeGovernanceOptions): string | undefined {
	const usingTmp = !options.spillDir;
	const uid = typeof process.getuid === "function" ? process.getuid() : "local";
	const dir = options.spillDir ?? join(tmpdir(), `drone-codemode-outputs-${uid}`);
	const sessionTag =
		(options.sessionId ?? "session").replaceAll(/[^A-Za-z0-9_-]/gu, "").slice(0, 24) || "session";
	const payload = usingTmp ? redactRecall(text) : text;
	const hash = createHash("sha256").update(payload).digest("hex").slice(0, 12);
	const filePath = join(dir, `${sessionTag}-${hash}.txt`);
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const dirStat = lstatSync(dir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined;
		chmodSync(dir, 0o700);
		try {
			writeFileSync(filePath, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
			const fileStat = lstatSync(filePath);
			if (fileStat.isSymbolicLink() || !fileStat.isFile()) return undefined;
		}
		return filePath;
	} catch {
		return undefined;
	}
}

function extractErrorLines(text: string): string[] {
	const seen = new Set<string>();
	const found: string[] = [];
	for (const raw of text.split(/\r?\n/u)) {
		const line = raw.trim();
		if (!line || !ERROR_LINE_RE.test(line)) continue;
		const clean = line.length > 220 ? `${line.slice(0, 219)}…` : line;
		if (seen.has(clean)) continue;
		seen.add(clean);
		found.push(clean);
		if (found.length >= MAX_ERROR_LINES) break;
	}
	return found;
}

function sliceLineSafe(text: string, budget: number, side: "head" | "tail"): string {
	if (text.length <= budget) return text;
	if (side === "head") {
		const raw = text.slice(0, budget);
		const nl = raw.lastIndexOf("\n");
		return nl >= Math.floor(budget * 0.5) ? raw.slice(0, nl) : raw;
	}
	const raw = text.slice(text.length - budget);
	const nl = raw.indexOf("\n");
	return nl >= 0 && nl <= Math.floor(budget * 0.5) ? raw.slice(nl + 1) : raw;
}

function buildOversizedSummaryText(
	text: string,
	textLimit: number,
	summary: CodemodeCallsSummary | undefined,
	fullOutputPath: string | undefined,
): string {
	const totalLines = text.split(/\r?\n/u).length;
	const errorLines = extractErrorLines(text);
	const sections: string[] = [
		`[codemode 结构化摘要] 原始输出 ${text.length} 字符（${totalLines} 行），已压缩至 <=${textLimit} 字符。`,
	];
	if (summary) sections.push(formatCodemodeCallStats(summary));
	if (errorLines.length > 0) {
		sections.push(
			`错误明细（保留全部匹配行，共 ${errorLines.length} 条）：\n${errorLines.map((l) => `- ${l}`).join("\n")}`,
		);
	}
	if (fullOutputPath) {
		sections.push(
			`完整输出路径：${fullOutputPath}\n分段读取指引：使用 read({ path: "${fullOutputPath}", offset: 1, limit: 200 }) 按行偏移分段查看，或调用 read_tool_output。`,
		);
	} else {
		sections.push("完整输出未落盘，请缩小脚本返回字段或使用 read_tool_output 查看历史结果。");
	}
	const head = sliceLineSafe(text, HEAD_BUDGET, "head");
	const tail = sliceLineSafe(text, TAIL_BUDGET, "tail");
	sections.push(`--- 头部片段 ---\n${head}`, `--- 尾部片段 ---\n${tail}`);
	const finalText = sections.join("\n\n");
	return finalText.length > textLimit ? `${finalText.slice(0, Math.max(200, textLimit - 1))}…` : finalText;
}

/**
 * Governs codemode tool results:
 * 1. Explicitly surfaces nested partial failures (`ok / failed / cancelled`) even when outer `isError === false`.
 * 2. Compresses exploratory outputs > 8,000 chars into a structured summary while preserving
 *    all error details, `fullOutputPath`, head/tail excerpts, and offset read instructions.
 */
export function governCodemodeResult(
	event: { toolName: string; content: unknown; details?: unknown; isError?: boolean },
	options: CodemodeGovernanceOptions = {},
): CodemodeGovernanceResult {
	if (!isCodemodeTool(event.toolName)) return { modified: false, truncated: false };
	const textLimit = options.textLimit ?? CODEMODE_TEXT_LIMIT;
	const { text, nonTextBlocks } = extractTextBlocks(event.content);
	const summary = summarizeCodemodeCalls(event.details);
	const hasPartialIssue = Boolean(summary && (summary.failed > 0 || summary.cancelled > 0));
	const isOversized = text.length > textLimit;
	if (!hasPartialIssue && !isOversized) return { modified: false, truncated: false, summary };

	const existingPath = existingFullOutputPath(event.details);
	const fullOutputPath = isOversized ? (existingPath ?? spillLargeOutput(text, options)) : existingPath;
	const baseDetails =
		event.details && typeof event.details === "object" && !Array.isArray(event.details)
			? { ...(event.details as Record<string, unknown>) }
			: {};
	const nextDetails: Record<string, unknown> = {
		...baseDetails,
		...(fullOutputPath ? { fullOutputPath } : {}),
		codemodeSummary: {
			total: summary?.total ?? 0,
			ok: summary?.ok ?? 0,
			failed: summary?.failed ?? 0,
			cancelled: summary?.cancelled ?? 0,
			partialFailure: hasPartialIssue,
			truncated: isOversized,
			originalChars: text.length,
			...(fullOutputPath ? { fullOutputPath } : {}),
		},
	};
	const nextText = isOversized
		? buildOversizedSummaryText(text, textLimit, summary, fullOutputPath)
		: (() => {
				const banner = `[codemode 部分失败提示] ${summary ? formatCodemodeCallStats(summary) : "nested call failure"}`;
				return text ? `${banner}\n\n${text}` : banner;
			})();
	return {
		modified: true,
		truncated: isOversized,
		summary,
		fullOutputPath,
		content: [{ type: "text", text: nextText }, ...nonTextBlocks],
		details: nextDetails,
	};
}
