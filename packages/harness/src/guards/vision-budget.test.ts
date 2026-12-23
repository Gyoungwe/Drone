import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	createVisionTurnState,
	evaluateVisionToolResult,
	parseImageDimensions,
	registerVisionBudgetGuard,
} from "./vision-budget.ts";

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
	it("parses PNG IHDR and JPEG SOF dimensions safely even on malformed/truncated buffers", () => {
		expect(parseImageDimensions(makePngBuffer(884, 507))).toEqual({ width: 884, height: 507 });
		expect(parseImageDimensions(makeJpegBuffer(1280, 720))).toEqual({ width: 1280, height: 720 });
		// JPEG with 0xff fill bytes before SOF0 and minimal 11-byte JPEG
		const fillJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xc0, 0x00, 0x07, 0x08, 0x02, 0x58, 0x03, 0x20]);
		expect(parseImageDimensions(fillJpeg)).toEqual({ width: 800, height: 600 });
		const minJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x07, 0x08, 0x01, 0x00, 0x02, 0x00]);
		expect(parseImageDimensions(minJpeg)).toEqual({ width: 512, height: 256 });
		// Malformed / truncated / zero-length buffers must return undefined and never throw
		expect(parseImageDimensions(Buffer.alloc(0))).toBeUndefined();
		expect(parseImageDimensions(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBeUndefined();
		expect(
			parseImageDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x03, 0x08, 0x01, 0x00, 0x02, 0x00])),
		).toBeUndefined();
		expect(parseImageDimensions(Buffer.from("not-an-image"))).toBeUndefined();
	});

	it("bounds JPEG marker scan and oversized base64 payloads against DoS", () => {
		// 4 MiB adversarial JPEG filled with standalone TEM markers (0xff 0x01)
		const adversarial = Buffer.alloc(4 * 1024 * 1024);
		adversarial[0] = 0xff;
		adversarial[1] = 0xd8;
		for (let i = 2; i < adversarial.length; i += 2) {
			adversarial[i] = 0xff;
			adversarial[i + 1] = 0x01;
		}
		const t0 = performance.now();
		expect(parseImageDimensions(adversarial)).toBeUndefined();
		expect(performance.now() - t0).toBeLessThan(200);

		// Oversized 8 MiB malformed base64 payload does not throw and deduplicates cleanly
		const state = createVisionTurnState();
		const hugeB64 = "A".repeat(8 * 1024 * 1024);
		const first = evaluateVisionToolResult(state, {
			toolName: "read",
			input: { path: "results/huge.png" },
			content: [{ type: "image", data: hugeB64, mimeType: "image/png" }],
		});
		expect(first.blockedDuplicate).toBe(false);
		const second = evaluateVisionToolResult(state, {
			toolName: "read",
			input: { path: "results/huge.png" },
			content: [{ type: "image", data: hugeB64, mimeType: "image/png" }],
		});
		expect(second.blockedDuplicate).toBe(true);
		expect(second.content?.some((b) => b.type === "image")).toBe(false);
	});
});

describe("vision-budget guard duplicate and crop budget", () => {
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

const imgBlock = (width: number, height: number, salt: number) => ({
	type: "image" as const,
	data: makePngBuffer(width, height, salt).toString("base64"),
	mimeType: "image/png" as const,
});

describe("vision-budget guard original vs derived decoupling", () => {
	it("allows 4-9 Nature final figures (1200x550 and t/strip/tile/slice/roi/patch/quad names) via show_image", () => {
		const finalNames = [
			"results/fig1_t1.png",
			"results/fig2_t2.png",
			"results/fig3_t3.png",
			"results/fig4_t4.png",
			"results/panel_strip.png",
			"results/tile_01.png",
			"results/slice_a.png",
			"results/roi_1.png",
			"results/patch_quad.png",
		];

		// Sequential single-image show_image calls (short edge 550 <= 600 must NOT trigger crop budget)
		const seqState = createVisionTurnState();
		for (let i = 0; i < finalNames.length; i += 1) {
			const res = evaluateVisionToolResult(seqState, {
				toolName: "show_image",
				input: { paths: [finalNames[i]] },
				details: { attachedPaths: [finalNames[i]] },
				content: [imgBlock(1200, 550, 200 + i)],
			});
			expect(res.blockedDuplicate).toBe(false);
			expect(res.blockedCropBudget).toBe(false);
			expect(res.blockedOriginalBudget).toBe(false);
			expect(res.content?.some((b) => b.type === "image")).toBe(true);
		}
		expect(seqState.originalContextImages).toBe(9);
		expect(seqState.derivedCropCount).toBe(0);

		// 10th original image hits original budget (NOT crop budget)
		const tenth = evaluateVisionToolResult(seqState, {
			toolName: "show_image",
			input: { paths: ["results/fig10.png"] },
			content: [imgBlock(1200, 550, 299)],
		});
		expect(tenth.blockedOriginalBudget).toBe(true);
		expect(tenth.blockedCropBudget).toBe(false);
		expect(tenth.content?.some((b) => b.type === "image")).toBe(false);
		expect(tenth.content?.some((b) => b.text?.includes("9 original images / 16 MiB this turn"))).toBe(true);

		// Batch show_image call with all 9 final figures passes completely
		const batchState = createVisionTurnState();
		const batch = evaluateVisionToolResult(batchState, {
			toolName: "show_image",
			input: { paths: finalNames },
			details: { attachedPaths: finalNames },
			content: finalNames.map((_, i) => imgBlock(1200, 550, 300 + i)),
		});
		expect(batch.blockedCropBudget).toBe(false);
		expect(batch.blockedOriginalBudget).toBe(false);
		expect(batch.content?.filter((b) => b.type === "image")).toHaveLength(9);
		expect(batchState.originalContextImages).toBe(9);
		expect(batchState.derivedCropCount).toBe(0);
	});
});

describe("vision-budget guard 16 MiB byte budget", () => {
	it("enforces 16 MiB original byte budget independently from 3 derived crop budget", () => {
		const state = createVisionTurnState();
		const makeSizedPng = (bytes: number, salt: number): string => {
			const buf = Buffer.alloc(bytes);
			makePngBuffer(1400, 900, salt).copy(buf, 0);
			return buf.toString("base64");
		};

		// 3 temp derived crops allowed via show_image without consuming original image quota
		for (let i = 1; i <= 3; i += 1) {
			const crop = evaluateVisionToolResult(state, {
				toolName: "show_image",
				input: { paths: [`/var/folders/ab/cd/T/zoom_${i}.png`] },
				content: [imgBlock(900, 700, 400 + i)],
			});
			expect(crop.blockedCropBudget).toBe(false);
			expect(crop.blockedOriginalBudget).toBe(false);
		}
		expect(state.derivedCropCount).toBe(3);
		expect(state.originalContextImages).toBe(0);

		// Two 7 MiB original figures pass (14 MiB <= 16 MiB); third 3 MiB figure exceeds 16 MiB
		for (let i = 1; i <= 2; i += 1) {
			const ok = evaluateVisionToolResult(state, {
				toolName: "show_image",
				input: { paths: [`results/large_${i}.png`] },
				content: [{ type: "image", data: makeSizedPng(7 * 1024 * 1024, 410 + i), mimeType: "image/png" }],
			});
			expect(ok.modified).toBe(false);
			expect(ok.blockedOriginalBudget).toBe(false);
		}
		const overBytes = evaluateVisionToolResult(state, {
			toolName: "show_image",
			input: { paths: ["results/large_3.png"] },
			content: [{ type: "image", data: makeSizedPng(3 * 1024 * 1024, 413), mimeType: "image/png" }],
		});
		expect(overBytes.blockedOriginalBudget).toBe(true);
		expect(overBytes.blockedCropBudget).toBe(false);
		expect(overBytes.content?.some((b) => b.type === "image")).toBe(false);
		expect(overBytes.content?.some((b) => b.text?.includes("9 original images / 16 MiB this turn"))).toBe(
			true,
		);
	});
});

describe("vision-budget guard read temp-dir and attachedPaths alignment", () => {
	it("keeps read temp-dir crop guard and does not misclassify narrowed non-crop names on read", () => {
		const state = createVisionTurnState();
		const nonCrop = ["results/fig1_t1.png", "results/panel_strip.png", "results/roi_1.png"];
		for (const [idx, name] of nonCrop.entries()) {
			const res = evaluateVisionToolResult(state, {
				toolName: "read",
				input: { path: name },
				content: [imgBlock(1400, 900, 500 + idx)],
			});
			expect(res.modified).toBe(false);
		}
		expect(state.derivedCropCount).toBe(0);
		expect(state.originalContextImages).toBe(3);

		// read on /tmp/ still counts toward derivedCropCount and hard-stops on 4th
		for (let i = 1; i <= 3; i += 1) {
			const ok = evaluateVisionToolResult(state, {
				toolName: "read",
				input: { path: `/tmp/temp_view_${i}.png` },
				content: [imgBlock(1400, 900, 520 + i)],
			});
			expect(ok.blockedCropBudget).toBe(false);
		}
		const fourth = evaluateVisionToolResult(state, {
			toolName: "read",
			input: { path: "/tmp/temp_view_4.png" },
			content: [imgBlock(1400, 900, 524)],
		});
		expect(fourth.blockedCropBudget).toBe(true);
		expect(fourth.content?.some((b) => b.type === "image")).toBe(false);
	});

	it("aligns paths 1:1 via event.details.attachedPaths when an oversized image was skipped", () => {
		const state = createVisionTurnState();
		// input.paths[0] was skipped (>4 MiB); actual content blocks correspond to attachedPaths
		const res = evaluateVisionToolResult(state, {
			toolName: "show_image",
			input: { paths: ["/tmp/crop_skipped_oversize.png", "results/fig1.png", "/tmp/crop_actual.png"] },
			details: { attachedPaths: ["results/fig1.png", "/tmp/crop_actual.png"] },
			content: [imgBlock(1400, 900, 601), imgBlock(1400, 900, 602)],
		});
		expect(res.modified).toBe(false);
		expect(state.originalContextImages).toBe(1);
		expect(state.derivedCropCount).toBe(1);

		// /tmp/fig1_t1.png via show_image (temp dir without crop token) is treated as original
		const nonCropTmp = evaluateVisionToolResult(state, {
			toolName: "show_image",
			input: { paths: ["/tmp/fig1_t1.png"] },
			content: [imgBlock(1200, 550, 603)],
		});
		expect(nonCropTmp.blockedCropBudget).toBe(false);
		expect(state.originalContextImages).toBe(2);
		expect(state.derivedCropCount).toBe(1);

		// Truncated/mismatched attachedPaths falls back to input.paths instead of dropping crop paths
		const mismatch = evaluateVisionToolResult(state, {
			toolName: "show_image",
			input: { paths: ["/tmp/crop_m1.png", "/tmp/crop_m2.png"] },
			details: { attachedPaths: ["results/only_one.png"] },
			content: [imgBlock(1400, 900, 604), imgBlock(1400, 900, 605)],
		});
		expect(mismatch.blockedCropBudget).toBe(false);
		expect(state.derivedCropCount).toBe(3);
	});
});

describe("vision-budget guard turn reset", () => {
	it("resets vision budget on a new user turn via registerVisionBudgetGuard and forwards details", () => {
		const handlers = new Map<string, Array<(event: Record<string, unknown>) => unknown>>();
		const fakePi = {
			on: (name: string, fn: (event: Record<string, unknown>) => unknown) => {
				const list = handlers.get(name) ?? [];
				list.push(fn);
				handlers.set(name, list);
			},
		} as unknown as ExtensionAPI;
		registerVisionBudgetGuard(fakePi);
		const onToolResult = handlers.get("tool_result")?.[0];
		const onBeforeStart = handlers.get("before_agent_start")?.[0];
		const img = makePngBuffer(1200, 900, 77).toString("base64");
		const ev = {
			toolName: "read",
			input: { path: "results/fig.png" },
			content: [{ type: "image", data: img, mimeType: "image/png" }],
		};
		expect(onToolResult?.(ev)).toBeUndefined();
		const dup = onToolResult?.(ev) as { content?: Array<{ type: string }> } | undefined;
		expect(dup?.content?.some((b) => b.type === "image")).toBe(false);
		// Non-user wakeup must NOT reset budget
		onBeforeStart?.({ messageType: "custom" });
		const stillDup = onToolResult?.(ev) as { content?: Array<{ type: string }> } | undefined;
		expect(stillDup?.content?.some((b) => b.type === "image")).toBe(false);
		onBeforeStart?.({ messageType: "user" });
		expect(onToolResult?.(ev)).toBeUndefined();
		// Verify event.details.attachedPaths is forwarded through registerVisionBudgetGuard
		for (let i = 1; i <= 3; i += 1) {
			const res = onToolResult?.({
				toolName: "show_image",
				input: { paths: ["results/skipped.png", `/tmp/crop_${i}.png`] },
				details: { attachedPaths: [`/tmp/crop_${i}.png`] },
				content: [imgBlock(1200, 900, 80 + i)],
			});
			expect(res).toBeUndefined();
		}
		const fourthCrop = onToolResult?.({
			toolName: "show_image",
			input: { paths: ["results/skipped.png", "/tmp/crop_4.png"] },
			details: { attachedPaths: ["/tmp/crop_4.png"] },
			content: [imgBlock(1200, 900, 84)],
		}) as { content?: Array<{ type: string; text?: string }> } | undefined;
		expect(fourthCrop?.content?.some((b) => b.type === "image")).toBe(false);
		expect(fourthCrop?.content?.some((b) => b.text?.includes("crop budget reached"))).toBe(true);
	});
});
