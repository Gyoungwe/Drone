import { redactRecall } from "@gyoungwe/drone-harness/recall";
import type { PiCoreEntry, PiCoreLocation, PiCoreSource } from "../../extensions/pi-core-library";
import { createLogger } from "../../log";
import { type MemoryLayer, USER_AUTHOR } from "../../memory/author";
import { projectLayerAvailable } from "../../memory/placement";

const log = createLogger("durable-memory");

/** 长期记忆完整正文块的 token 预算（一次性整块加载，无需逐条调工具读）。 */
export const DURABLE_MEMORY_BUDGET = 2400;

const HEADER = "# 长期记忆（已完整加载，直接使用，无需再逐条调用工具读取）";

/** 粗估 token：中日韩一字约 1 token，其余约 4 字符 1 token；宁多估不少估。 */
function estimateTokens(text: string): number {
	const cjk =
		text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0;
	return cjk + Math.ceil((text.length - cjk) / 4);
}

/** 清洗长期记忆正文：剥离 <private> 标签并脱敏密钥，保留合理段落换行。 */
export function cleanDurableMemoryText(text: string): string {
	return redactRecall(text.replaceAll(/<private>[\s\S]*?(?:<\/private>|$)/giu, " "))
		.replaceAll("\r\n", "\n")
		.replaceAll(/\n{3,}/gu, "\n\n")
		.trim();
}

/** 作者可见性：主会话与各 Bot 均能读 user、无作者历史条目及自身写入的条目。 */
export function isMemoryVisibleToBot(author: string | null | undefined, botId?: string): boolean {
	if (!author || author === USER_AUTHOR) return true;
	if (!botId) return true;
	return author === `bot:${botId}`;
}

export interface DurableMemoryItem {
	layer: MemoryLayer;
	title: string;
	body: string;
	claim: "fact" | "judgment";
	updatedAt: number;
}

function updatedAtByFile(
	revisions: ReadonlyArray<{ file: string; action: string; at: string }>,
): Map<string, number> {
	const map = new Map<string, number>();
	for (const rev of revisions) {
		if (rev.action === "forget") continue;
		const ts = Date.parse(rev.at);
		if (!Number.isFinite(ts)) continue;
		const prev = map.get(rev.file);
		if (prev === undefined || ts > prev) map.set(rev.file, ts);
	}
	return map;
}

function toDurableItems(
	layer: MemoryLayer,
	entries: readonly PiCoreEntry[],
	timestamps: ReadonlyMap<string, number>,
	botId?: string,
): DurableMemoryItem[] {
	const items: DurableMemoryItem[] = [];
	for (const entry of entries) {
		if (!isMemoryVisibleToBot(entry.author, botId)) continue;
		const title = cleanDurableMemoryText(entry.name || entry.file);
		const body = cleanDurableMemoryText(entry.body || entry.description || "");
		if (!title && !body) continue;
		items.push({
			layer,
			title: title || entry.file,
			body,
			claim: entry.claim === "fact" ? "fact" : "judgment",
			updatedAt: timestamps.get(entry.file) ?? 0,
		});
	}
	return items.sort((a, b) => b.updatedAt - a.updatedAt);
}

function formatLine(item: DurableMemoryItem): string {
	const head = `- **${item.title}** [${item.claim}]`;
	return item.body ? `${head}：${item.body}` : head;
}

function truncateLineToBudget(prefix: string, line: string, budget: number): string {
	let low = 0;
	let high = line.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (estimateTokens(`${prefix}${line.slice(0, mid)}…`) <= budget) low = mid;
		else high = mid - 1;
	}
	return low > 0 ? `${line.slice(0, low)}…` : "";
}

/** 将多层长期记忆条目渲染为单块完整正文，按最新优先在预算内全量拼入。 */
export function renderDurableMemoryBlock(
	items: readonly DurableMemoryItem[],
	budget = DURABLE_MEMORY_BUDGET,
): { text: string; count: number } {
	const projectItems = items.filter((i) => i.layer === "project");
	const globalItems = items.filter((i) => i.layer === "global");
	if (projectItems.length === 0 && globalItems.length === 0) return { text: "", count: 0 };

	let text = HEADER;
	let count = 0;

	const appendSection = (heading: string, list: readonly DurableMemoryItem[]) => {
		if (list.length === 0) return;
		let section = `\n## ${heading}`;
		let added = 0;
		for (const item of list) {
			const line = `\n${formatLine(item)}`;
			if (estimateTokens(text + section + line) > budget) {
				if (count === 0 && added === 0) {
					const truncated = truncateLineToBudget(text + section, line, budget);
					if (truncated) {
						section += truncated;
						added++;
						count++;
					}
				}
				break;
			}
			section += line;
			added++;
			count++;
		}
		if (added > 0) text += section;
	};

	appendSection("本项目记忆", projectItems);
	appendSection("全局记忆", globalItems);
	return count > 0 ? { text, count } : { text: "", count: 0 };
}

export interface LoadDurableMemoryOptions {
	piCore: PiCoreSource;
	cwd: string | null;
	allowedLayers: readonly MemoryLayer[];
	botId?: string;
	budget?: number;
}

export interface MemoryAccessLike {
	readonly project?: unknown;
	readonly global?: unknown;
}

/** 根据 bot 的 memoryAccess 过滤出允许读取的层（缺省两层都可读）。 */
export function readableLayersFromAccess(access: MemoryAccessLike | undefined): MemoryLayer[] {
	const layers: MemoryLayer[] = [];
	if (access?.project !== "off") layers.push("project");
	if (access?.global !== "off") layers.push("global");
	return layers;
}

/**
 * 一次性读取当前会话可见的全部文件型长期记忆（项目层 + 全局层）并拼成完整正文块。
 * 任何读盘异常只记日志并返回空块，绝不阻塞会话启动。
 */
export async function loadDurableMemoryBlock(
	options: LoadDurableMemoryOptions,
): Promise<{ text: string; count: number }> {
	if (options.allowedLayers.length === 0) return { text: "", count: 0 };
	try {
		const lib = await options.piCore.lib();
		const items: DurableMemoryItem[] = [];

		const readLayer = (layer: MemoryLayer, location: PiCoreLocation) => {
			try {
				const { entries } = lib.listMemories(location);
				if (entries.length === 0) return;
				let timestamps = new Map<string, number>();
				try {
					timestamps = updatedAtByFile(lib.memoryHistory(location).revisions);
				} catch {
					// 历史记录不可读时降级为原顺序
				}
				items.push(...toDurableItems(layer, entries, timestamps, options.botId));
			} catch (error) {
				log.warn("failed to read durable memory layer", { layer, error: String(error) });
			}
		};

		if (options.allowedLayers.includes("project") && projectLayerAvailable(options.cwd)) {
			readLayer("project", { layer: "project", projectPath: options.cwd });
		}
		if (options.allowedLayers.includes("global")) {
			readLayer("global", { layer: "global" });
		}
		return renderDurableMemoryBlock(items, options.budget);
	} catch (error) {
		log.warn("durable memory load skipped", { error: String(error) });
		return { text: "", count: 0 };
	}
}
