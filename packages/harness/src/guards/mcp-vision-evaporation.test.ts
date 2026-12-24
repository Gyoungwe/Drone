import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import {
	DEFAULT_MAX_MCP_IMAGE_FRAMES,
	evaporateMcpImages,
	type McpMessageLike,
	registerMcpVisionEvaporation,
} from "./mcp-vision-evaporation.ts";

function makeFakeBase64Image(rawByteLen: number, label: number): string {
	return Buffer.alloc(rawByteLen, (label % 250) + 1).toString("base64");
}

function makeMcpScreenshotTurn(turn: number, rawByteLen = 64 * 1024): McpMessageLike {
	return {
		role: "toolResult",
		toolName: "mcp__agent-desktop__screenshot",
		content: [
			{ type: "text", text: `window: Safari - Tab ${turn}\nCaptured desktop screenshot` },
			{ type: "image", mimeType: "image/png", data: makeFakeBase64Image(rawByteLen, turn) },
		],
	};
}

function countImageBlocks(messages: readonly McpMessageLike[]): number {
	let count = 0;
	for (const msg of messages) {
		if (!Array.isArray(msg.content)) continue;
		for (const block of msg.content) {
			if (block && typeof block === "object" && (block as { type?: unknown }).type === "image") {
				count += 1;
			}
		}
	}
	return count;
}

function totalSerializedImageBytes(messages: readonly McpMessageLike[]): number {
	let bytes = 0;
	for (const msg of messages) {
		if (!Array.isArray(msg.content)) continue;
		for (const block of msg.content) {
			if (
				block &&
				typeof block === "object" &&
				(block as { type?: unknown }).type === "image" &&
				typeof (block as { data?: unknown }).data === "string"
			) {
				bytes += (block as { data: string }).data.length;
			}
		}
	}
	return bytes;
}

it("evaporates older frames across 10 sequential mcp__agent-desktop__* turns, keeping <= 3 frames and O(1) image payload", () => {
	const tenTurns = Array.from({ length: 10 }, (_, idx) => makeMcpScreenshotTurn(idx + 1, 64 * 1024));
	const twentyTurns = Array.from({ length: 20 }, (_, idx) => makeMcpScreenshotTurn(idx + 1, 64 * 1024));

	const res10 = evaporateMcpImages(tenTurns);
	const res20 = evaporateMcpImages(twentyTurns);

	expect(res10.modified).toBe(true);
	expect(res10.totalFrames).toBe(10);
	expect(res10.keptFrames).toBe(DEFAULT_MAX_MCP_IMAGE_FRAMES);
	expect(res10.evaporatedFrames).toBe(7);
	expect(res10.savedBytes).toBe(7 * 64 * 1024);
	expect(countImageBlocks(res10.messages)).toBe(3);

	// O(1) active image bytes: 20 turns has the exact same serialized image payload size as 10 turns
	expect(countImageBlocks(res20.messages)).toBe(3);
	expect(totalSerializedImageBytes(res20.messages)).toBe(totalSerializedImageBytes(res10.messages));

	// Older 7 frames replaced with compact deterministic placeholders preserving tool, frame, window title, and saved bytes
	for (let i = 0; i < 7; i += 1) {
		const content = res10.messages[i]?.content as Array<{ type: string; text?: string }>;
		expect(content.some((b) => b.type === "image")).toBe(false);
		const placeholder = content[1]?.text ?? "";
		expect(placeholder).toContain("MCP 历史截图已蒸发以节省上下文");
		expect(placeholder).toContain("tool=mcp__agent-desktop__screenshot");
		expect(placeholder).toContain(`frame=#${i + 1}`);
		expect(placeholder).toContain(`Safari - Tab ${i + 1}`);
		expect(placeholder).toContain("64.0 KiB");
		expect(placeholder).toContain("保留最近 3 帧");
	}
	// Most recent 3 frames (#8, #9, #10) remain intact as image blocks
	for (let i = 7; i < 10; i += 1) {
		const content = res10.messages[i]?.content as Array<{ type: string; data?: string }>;
		expect(content[1]?.type).toBe("image");
		expect(typeof content[1]?.data).toBe("string");
	}
	// Original array is never mutated in place
	expect(countImageBlocks(tenTurns)).toBe(10);
});

it("supports maxFrames=2, leaves non-MCP images untouched, and tolerates malformed blocks", () => {
	const nonMcpRead: McpMessageLike = {
		role: "toolResult",
		toolName: "read",
		content: [{ type: "image", mimeType: "image/png", data: makeFakeBase64Image(1024, 99) }],
	};
	const userImg: McpMessageLike = {
		role: "user",
		content: [{ type: "image", mimeType: "image/png", data: makeFakeBase64Image(1024, 98) }],
	};
	const malformed: McpMessageLike[] = [
		null as unknown as McpMessageLike,
		{ role: "toolResult", toolName: "mcp__agent-desktop__screenshot", content: "not-an-array" },
		{ role: "toolResult", toolName: 123 as unknown as string, content: [null, { type: "image" }] },
	];
	const messages: McpMessageLike[] = [
		nonMcpRead,
		userImg,
		...malformed,
		makeMcpScreenshotTurn(1, 2048),
		makeMcpScreenshotTurn(2, 2048),
		makeMcpScreenshotTurn(3, 2048),
		makeMcpScreenshotTurn(4, 2048),
	];

	const res = evaporateMcpImages(messages, { maxFrames: 2 });
	expect(res.modified).toBe(true);
	expect(res.keptFrames).toBe(2);
	expect(res.evaporatedFrames).toBe(2);
	// Non-MCP images remain intact (2 non-MCP + 2 kept MCP + 1 malformed non-MCP = 5 image blocks total)
	const firstContent = res.messages[0]?.content as Array<{ type: string }> | undefined;
	const secondContent = res.messages[1]?.content as Array<{ type: string }> | undefined;
	expect(firstContent?.[0]?.type).toBe("image");
	expect(secondContent?.[0]?.type).toBe("image");
});

it("wires into pi context event without modifying turns with <= 3 MCP images", () => {
	let contextHandler:
		| ((event: { messages: McpMessageLike[] }) => { messages: McpMessageLike[] } | undefined)
		| undefined;
	const pi = {
		on: (name: string, fn: typeof contextHandler) => {
			if (name === "context") contextHandler = fn;
		},
	} as unknown as ExtensionAPI;

	registerMcpVisionEvaporation(pi);
	expect(contextHandler).toBeDefined();
	expect(
		contextHandler?.({ messages: [makeMcpScreenshotTurn(1), makeMcpScreenshotTurn(2)] }),
	).toBeUndefined();

	const five = Array.from({ length: 5 }, (_, i) => makeMcpScreenshotTurn(i + 1, 1024));
	const next = contextHandler?.({ messages: five });
	expect(next).toBeDefined();
	expect(countImageBlocks(next?.messages ?? [])).toBe(3);
});

it("handles 30 turns, multiple images in a single message, and preserves optional timestamp without mutating input", () => {
	const thirty = Array.from({ length: 30 }, (_, i) => ({
		...makeMcpScreenshotTurn(i + 1, 32 * 1024),
		timestamp: Date.UTC(2026, 11, 24, 10, i, 0),
	}));
	const res30 = evaporateMcpImages(thirty);
	expect(res30.totalFrames).toBe(30);
	expect(res30.keptFrames).toBe(3);
	expect(res30.evaporatedFrames).toBe(27);
	expect(countImageBlocks(res30.messages)).toBe(3);
	const firstContent = res30.messages[0]?.content as Array<{ text?: string }> | undefined;
	const firstPlaceholder = firstContent?.[1]?.text ?? "";
	expect(firstPlaceholder).toContain("ts=2026-12-24T10:00:00.000Z");

	const multiImgMsg: McpMessageLike = {
		role: "toolResult",
		toolName: "mcp__agent-desktop__screenshot",
		content: [
			{ type: "text", text: `window: MultiView\n${"x".repeat(50_000)}` },
			{ type: "image", mimeType: "image/png", data: makeFakeBase64Image(4096, 1) },
			{ type: "image", mimeType: "image/png", data: makeFakeBase64Image(4096, 2) },
			{ type: "image", mimeType: "image/png", data: makeFakeBase64Image(4096, 3) },
			{ type: "image", mimeType: "image/png", data: makeFakeBase64Image(4096, 4) },
		],
	};
	const multiRes = evaporateMcpImages([multiImgMsg], { maxFrames: 2 });
	expect(multiRes.modified).toBe(true);
	expect(multiRes.keptFrames).toBe(2);
	expect(multiRes.evaporatedFrames).toBe(2);
	expect(countImageBlocks(multiRes.messages)).toBe(2);
	const blocks = multiRes.messages[0]?.content as Array<{ type: string; text?: string }>;
	expect(blocks[1]?.type).toBe("text");
	expect(blocks[2]?.type).toBe("text");
	expect(blocks[3]?.type).toBe("image");
	expect(blocks[4]?.type).toBe("image");
	// Original message remains unmutated with all 4 images intact.
	expect(countImageBlocks([multiImgMsg])).toBe(4);
});
