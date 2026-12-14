import { describe, expect, it } from "vitest";
import { createVisionTurnState, evaluateVisionToolResult, parseImageDimensions } from "./vision-budget.ts";

function makePngBuffer(width: number, height: number, salt = 0): Buffer {
	const buf = Buffer.alloc(32);
	// PNG signature
	buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
	// IHDR chunk length & type
	buf.writeUInt32BE(13, 8);
	buf.write("IHDR", 12, "ascii");
	buf.writeUInt32BE(width, 16);
	buf.writeUInt32BE(height, 20);
	buf[24] = salt & 0xff;
	buf[25] = (salt >> 8) & 0xff;
	return buf;
}

function makeJpegBuffer(width: number, height: number): Buffer {
	const buf = Buffer.alloc(16);
	buf[0] = 0xff;
	buf[1] = 0xd8; // SOI
	buf[2] = 0xff;
	buf[3] = 0xc0; // SOF0
	buf.writeUInt16BE(11, 4); // length
	buf[6] = 8; // precision
	buf.writeUInt16BE(height, 7);
	buf.writeUInt16BE(width, 9);
	return buf;
}

describe("vision-budget guard", () => {
	it("parses PNG IHDR and JPEG SOF dimensions with zero external dependencies", () => {
		expect(parseImageDimensions(makePngBuffer(884, 507))).toEqual({ width: 884, height: 507 });
		expect(parseImageDimensions(makeJpegBuffer(1280, 720))).toEqual({ width: 1280, height: 720 });
		expect(parseImageDimensions(Buffer.from("not-an-image"))).toBeUndefined();
	});

	it("blocks duplicate image hash on 2nd observation and hard-stops on 4th temp derived crop", () => {
		const state = createVisionTurnState();
		const originalB64 = makePngBuffer(884, 507, 1).toString("base64");

		// 1st read of 884x507 PNG succeeds with image intact + small-image resolution note
		const first = evaluateVisionToolResult(state, {
			toolName: "read",
			input: { path: "figure_table.png" },
			content: [
				{ type: "text", text: "Read image file" },
				{ type: "image", data: originalB64, mimeType: "image/png" },
			],
		});
		expect(first.blockedDuplicate).toBe(false);
		expect(first.blockedCropBudget).toBe(false);
		expect(first.content?.some((b) => b.type === "image")).toBe(true);
		expect(first.content?.some((b) => b.type === "text" && b.text?.includes("884×507"))).toBe(true);

		// 2nd show_image of the same PNG bytes is blocked (no image bytes re-injected)
		const dup = evaluateVisionToolResult(state, {
			toolName: "show_image",
			input: { paths: ["figure_table.png"] },
			content: [{ type: "image", data: originalB64, mimeType: "image/png" }],
		});
		expect(dup.modified).toBe(true);
		expect(dup.blockedDuplicate).toBe(true);
		expect(dup.content?.some((b) => b.type === "image")).toBe(false);
		expect(dup.content?.some((b) => b.type === "text" && b.text?.includes("884×507"))).toBe(true);

		// /tmp/crop1..3.png allowed (different hashes), 4th /tmp/crop4.png triggers hard stop
		for (let i = 1; i <= 3; i += 1) {
			const res = evaluateVisionToolResult(state, {
				toolName: "show_image",
				input: { paths: [`/tmp/crop${i}.png`] },
				content: [
					{ type: "image", data: makePngBuffer(800, 450, 10 + i).toString("base64"), mimeType: "image/png" },
				],
			});
			expect(res.blockedCropBudget).toBe(false);
			expect((res.content ?? []).some((b) => b.type === "image") || !res.modified).toBe(true);
		}

		const fourth = evaluateVisionToolResult(state, {
			toolName: "show_image",
			input: { paths: ["/tmp/crop4.png"] },
			content: [
				{ type: "image", data: makePngBuffer(800, 450, 14).toString("base64"), mimeType: "image/png" },
			],
		});
		expect(fourth.modified).toBe(true);
		expect(fourth.blockedCropBudget).toBe(true);
		expect(fourth.content?.some((b) => b.type === "image")).toBe(false);
	});

	it("does not interfere with UI-only show_image or distinct high-res multi-image galleries", () => {
		const state = createVisionTurnState();
		// UI-only show_image (include_in_context: false -> no image blocks)
		const uiOnly = evaluateVisionToolResult(state, {
			toolName: "show_image",
			input: { paths: ["/tmp/preview.png"], include_in_context: false },
			content: [{ type: "text", text: "Displayed image in UI only" }],
		});
		expect(uiOnly.modified).toBe(false);

		// 5 distinct high-res gallery figures in results/
		for (let i = 1; i <= 5; i += 1) {
			const res = evaluateVisionToolResult(state, {
				toolName: "show_image",
				input: { paths: [`results/figure_${i}.png`] },
				content: [
					{
						type: "image",
						data: makePngBuffer(1400, 900, 100 + i).toString("base64"),
						mimeType: "image/png",
					},
				],
			});
			expect(res.modified).toBe(false);
			expect(res.blockedDuplicate).toBe(false);
			expect(res.blockedCropBudget).toBe(false);
		}
	});
});
