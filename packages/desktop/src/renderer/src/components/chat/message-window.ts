import type { ChatRowOrProcess } from "@drone/shared";

/** 默认挂载最近 40 行（百轮长会话瞬间首帧打开，降低 DOM 与无障碍树重排开销） */
export const INITIAL_MOUNT_ROWS = 40;

/** 向上滚动或点击「加载更早消息」时单次向前补载行数 */
export const LOAD_OLDER_BATCH = 40;

/** 编程跳转至未挂载历史行时，在目标行之前额外保留的上文余量行数 */
export const JUMP_CONTEXT_ROWS = 4;

/** 滚动条距顶小于该像素值时自动增量补载更早消息 */
export const LOAD_OLDER_TOP_THRESHOLD_PX = 240;

/** 末尾处于首屏视口范围内的行数，不施加 content-visibility: auto 防止延迟首帧 */
export const DEFERRED_TAIL_SKIP_ROWS = 6;

/** Minimap 悬停预览摘要最大字符数 */
const PREVIEW_MAX_CHARS = 72;

export interface MinimapTurn {
	/** 0-based 用户提问轮次索引 */
	turnIndex: number;
	/** 在完整 grouped 行数组中的索引 */
	rowIndex: number;
	/** 对应行唯一 key（与 DOM `data-chat-row-key` 对齐） */
	rowKey: string;
	/** 用户提问首行纯文本摘要（截断） */
	preview: string;
	/** 提问时间戳 */
	timestamp: number;
}

export interface MountedWindowSlice<T> {
	startIndex: number;
	hiddenCount: number;
	visibleRows: readonly T[];
}

/** 计算当前挂载窗口的起始行索引（`totalRows <= INITIAL_MOUNT_ROWS` 时恒为 0） */
export function computeMountedStartIndex(totalRows: number, mountedCount: number): number {
	if (totalRows <= INITIAL_MOUNT_ROWS) return 0;
	const effective = Math.max(INITIAL_MOUNT_ROWS, mountedCount);
	return Math.max(0, totalRows - effective);
}

/** 截取当前应挂载的尾部窗口切片，并附带上方未挂载行数 */
export function sliceMountedRows<T>(rows: readonly T[], mountedCount: number): MountedWindowSlice<T> {
	const startIndex = computeMountedStartIndex(rows.length, mountedCount);
	return {
		startIndex,
		hiddenCount: startIndex,
		visibleRows: startIndex === 0 ? rows : rows.slice(startIndex),
	};
}

/** 向上补载一批更早消息后的新挂载行数 */
export function expandWindowForLoadOlder(
	totalRows: number,
	currentMountedCount: number,
	batch = LOAD_OLDER_BATCH,
): number {
	const base = Math.max(INITIAL_MOUNT_ROWS, currentMountedCount);
	return Math.min(totalRows, base + Math.max(1, batch));
}

/** 扩展挂载窗口以覆盖目标行（含少量上文余量），供 Minimap 点击/键盘跳转使用 */
export function expandWindowToIncludeRow(
	totalRows: number,
	currentMountedCount: number,
	targetRowIndex: number,
	contextRows = JUMP_CONTEXT_ROWS,
): number {
	if (totalRows <= INITIAL_MOUNT_ROWS) return totalRows;
	const clampedTarget = Math.max(0, Math.min(totalRows - 1, targetRowIndex));
	const desiredStart = Math.max(0, clampedTarget - Math.max(0, contextRows));
	const neededCount = totalRows - desiredStart;
	return Math.min(totalRows, Math.max(INITIAL_MOUNT_ROWS, currentMountedCount, neededCount));
}

/** 仅对远离末尾首屏的历史行启用 `content-visibility: auto`，避免首屏元素触发额外可见性边界计算 */
export function shouldDeferRowRendering(indexInVisible: number, visibleCount: number): boolean {
	return visibleCount > DEFERRED_TAIL_SKIP_ROWS && indexInVisible < visibleCount - DEFERRED_TAIL_SKIP_ROWS;
}

/** 将用户提问整理为单行纯文本摘要（去多余空白并按上限截断） */
export function formatTurnPreview(rawText: string, maxChars = PREVIEW_MAX_CHARS): string {
	const firstLine =
		rawText
			.split(/\r?\n/)
			.map((line) => line.trim())
			.find((line) => line.length > 0) ?? "";
	const collapsed = firstLine.replaceAll(/\s+/g, " ").trim();
	if (collapsed.length <= maxChars) return collapsed;
	return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

/** 从完整 grouped 行序列提取全部用户提问轮次，供 Minimap 导航条渲染与跳轮定位 */
export function extractUserTurns(rows: readonly ChatRowOrProcess[]): MinimapTurn[] {
	const turns: MinimapTurn[] = [];
	for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
		const row = rows[rowIndex];
		if (row?.kind !== "message" || row.message.kind !== "user") continue;
		const skillLabel = row.message.skill ? `/${row.message.skill.name}` : "";
		const rawText = row.message.text.trim() || skillLabel;
		turns.push({
			turnIndex: turns.length,
			rowIndex,
			rowKey: row.key,
			preview: formatTurnPreview(rawText),
			timestamp: row.message.timestamp,
		});
	}
	return turns;
}

/**
 * 消息滚动容器类名：`overflow-anchor:none` 只在贴底跟随时生效（防 ProcessBlock 折叠反向锚定）；
 * 用户上翻阅读历史时交还原生 Scroll Anchoring，避免 content-visibility 离屏行由估高变实高时视口跳动。
 */
export function chatScrollerClassName(following: boolean): string {
	const base =
		"chat-scrollbar relative z-10 h-full overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable]";
	return following ? `${base} [overflow-anchor:none]` : base;
}
