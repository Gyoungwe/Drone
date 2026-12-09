import type { ChatRowOrProcess } from "@drone/shared";
import { describe, expect, it } from "vitest";
import {
	chatScrollerClassName,
	computeMountedStartIndex,
	expandWindowForLoadOlder,
	expandWindowToIncludeRow,
	extractUserTurns,
	formatTurnPreview,
	INITIAL_MOUNT_ROWS,
	shouldDeferRowRendering,
	sliceMountedRows,
} from "./message-window";

function makeRows(count: number): ChatRowOrProcess[] {
	return Array.from(
		{ length: count },
		(_, idx): ChatRowOrProcess => ({
			kind: "message",
			key: `row-${idx}`,
			message:
				idx % 2 === 0
					? {
							kind: "user",
							id: `u-${idx}`,
							text: `Question ${idx / 2 + 1}\nSecond line`,
							images: [],
							timestamp: 1000 + idx,
						}
					: {
							kind: "assistant",
							id: `a-${idx}`,
							text: `Answer ${(idx - 1) / 2 + 1}`,
							thinking: "",
							tools: [],
							timestamp: 1000 + idx,
						},
			metaInGroup: false,
			showActions: true,
			streaming: false,
		}),
	);
}

describe("message-window", () => {
	it("mounts all rows when total <= INITIAL_MOUNT_ROWS (40)", () => {
		const rows = makeRows(24);
		const slice = sliceMountedRows(rows, INITIAL_MOUNT_ROWS);
		expect(slice.startIndex).toBe(0);
		expect(slice.hiddenCount).toBe(0);
		expect(slice.visibleRows).toHaveLength(24);
	});

	it("mounts only the latest 40 rows by default when total > 40", () => {
		const rows = makeRows(100);
		const slice = sliceMountedRows(rows, INITIAL_MOUNT_ROWS);
		expect(slice.startIndex).toBe(60);
		expect(slice.hiddenCount).toBe(60);
		expect(slice.visibleRows).toHaveLength(40);
		expect(slice.visibleRows[0]?.key).toBe("row-60");
		expect(slice.visibleRows.at(-1)?.key).toBe("row-99");
	});

	it("expands window in +40 batches on loadOlder and clamps at totalRows", () => {
		expect(expandWindowForLoadOlder(100, 40)).toBe(80);
		expect(expandWindowForLoadOlder(100, 80)).toBe(100);
		expect(expandWindowForLoadOlder(100, 100)).toBe(100);
		expect(computeMountedStartIndex(100, 80)).toBe(20);
	});

	it("expands window to cover unmounted target row with context margin", () => {
		// 100 行，默认只挂后 40 行（startIndex = 60）；跳到第 10 行需扩展至覆盖 index 6（含 4 行上文余量）→ 94 行
		const nextMounted = expandWindowToIncludeRow(100, 40, 10, 4);
		expect(nextMounted).toBe(94);
		expect(computeMountedStartIndex(100, nextMounted)).toBe(6);

		// 跳到已在窗口内的行不缩小窗口
		expect(expandWindowToIncludeRow(100, 40, 85, 4)).toBe(40);
	});

	it("extracts user turns with clean single-line previews", () => {
		const rows = makeRows(6);
		const turns = extractUserTurns(rows);
		expect(turns).toHaveLength(3);
		expect(turns[0]).toMatchObject({
			turnIndex: 0,
			rowIndex: 0,
			rowKey: "row-0",
			preview: "Question 1",
		});
		expect(turns[2]).toMatchObject({
			turnIndex: 2,
			rowIndex: 4,
			rowKey: "row-4",
			preview: "Question 3",
		});
	});

	it("truncates long previews and keeps tail viewport rows non-deferred", () => {
		expect(formatTurnPreview("a".repeat(100), 20)).toBe(`${"a".repeat(19)}…`);
		expect(shouldDeferRowRendering(0, 40)).toBe(true);
		expect(shouldDeferRowRendering(33, 40)).toBe(true);
		expect(shouldDeferRowRendering(34, 40)).toBe(false);
		expect(shouldDeferRowRendering(39, 40)).toBe(false);
		expect(shouldDeferRowRendering(0, 4)).toBe(false);
	});
});

describe("chatScrollerClassName (T915 review)", () => {
	it("disables scroll anchoring only while following the bottom", () => {
		expect(chatScrollerClassName(true)).toContain("[overflow-anchor:none]");
		// 上翻阅读历史：交还原生锚定，content-visibility 离屏行首渲不跳视口
		expect(chatScrollerClassName(false)).not.toContain("overflow-anchor");
		expect(chatScrollerClassName(false)).toContain("[scrollbar-gutter:stable]");
	});
});
