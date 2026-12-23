import { describe, expect, it } from "vitest";
import {
	createVisionTurnState,
	evaluateVisionToolResult,
	MAX_TURN_DERIVED_IMAGE_BYTES,
	MAX_TURN_TOTAL_IMAGE_BYTES,
} from "./vision-budget.ts";

function makeSizedPngB64(bytes: number, salt: number, width = 900, height = 700): string {
	const buf = Buffer.alloc(Math.max(32, bytes));
	buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
	buf.writeUInt32BE(13, 8);
	buf.write("IHDR", 12, "ascii");
	buf.writeUInt32BE(width, 16);
	buf.writeUInt32BE(height, 20);
	buf[24] = salt & 0xff;
	buf[25] = (salt >> 8) & 0xff;
	return buf.toString("base64");
}

const img = (salt: number, bytes = 32, width = 900, height = 700) => ({
	type: "image" as const,
	data: makeSizedPngB64(bytes, salt, width, height),
	mimeType: "image/png" as const,
});

describe("vision-budget guard traversal and attachedPaths security", () => {
	it("catches relative and normalized traversal paths to system temp dirs", () => {
		const state = createVisionTurnState();
		const traversalPaths = [
			"../../../tmp/crop_1.png",
			"/usr/../tmp/crop_2.png",
			"..\\..\\tmp\\crop_3.png",
			"../../../tmp/crop_4.png",
		];
		for (let i = 0; i < 3; i += 1) {
			const res = evaluateVisionToolResult(state, {
				toolName: "show_image",
				input: { paths: [traversalPaths[i]] },
				content: [img(10 + i)],
			});
			expect(res.blockedCropBudget).toBe(false);
		}
		const fourth = evaluateVisionToolResult(state, {
			toolName: "show_image",
			input: { paths: [traversalPaths[3]] },
			content: [img(14)],
		});
		expect(fourth.blockedCropBudget).toBe(true);
		expect(fourth.content?.some((b) => b.type === "image")).toBe(false);
		expect(state.derivedCropCount).toBe(3);
		expect(state.originalContextImages).toBe(0);
	});

	it("rejects forged attachedPaths attempting to launder temp crops as originals", () => {
		const state = createVisionTurnState();
		const res = evaluateVisionToolResult(state, {
			toolName: "show_image",
			input: { paths: ["/tmp/crop_1.png", "/tmp/crop_2.png", "/tmp/crop_3.png", "/tmp/crop_4.png"] },
			details: {
				attachedPaths: ["results/f1.png", "results/f2.png", "results/f3.png", "results/f4.png"],
			},
			content: [img(21), img(22), img(23), img(24)],
		});
		expect(res.blockedCropBudget).toBe(true);
		expect(state.derivedCropCount).toBe(3);
		expect(state.originalContextImages).toBe(0);
		expect(res.content?.filter((b) => b.type === "image")).toHaveLength(3);
	});

	it("rejects forged attachedPaths attempting to disguise originals as temp crops after exhausting 9/16 MiB", () => {
		const state = createVisionTurnState();
		for (let i = 1; i <= 9; i += 1) {
			const ok = evaluateVisionToolResult(state, {
				toolName: "show_image",
				input: { paths: [`results/orig_${i}.png`] },
				content: [img(30 + i)],
			});
			expect(ok.blockedOriginalBudget).toBe(false);
		}
		expect(state.originalContextImages).toBe(9);

		const forged = evaluateVisionToolResult(state, {
			toolName: "show_image",
			input: { paths: ["results/big_1.png", "results/big_2.png"] },
			details: { attachedPaths: ["/tmp/crop_1.png", "/tmp/crop_2.png"] },
			content: [img(41, 4 * 1024 * 1024), img(42, 4 * 1024 * 1024)],
		});
		expect(forged.blockedOriginalBudget).toBe(true);
		expect(forged.blockedCropBudget).toBe(false);
		expect(state.derivedCropCount).toBe(0);
		expect(state.originalContextImages).toBe(9);
	});
});

describe("vision-budget guard derived and total byte caps", () => {
	it("enforces derived byte cap (6 MiB) and total turn byte cap (20 MiB)", () => {
		const state = createVisionTurnState();
		for (let i = 1; i <= 2; i += 1) {
			const ok = evaluateVisionToolResult(state, {
				toolName: "show_image",
				input: { paths: [`results/large_${i}.png`] },
				content: [img(50 + i, 8 * 1024 * 1024)],
			});
			expect(ok.blockedOriginalBudget).toBe(false);
		}
		expect(state.originalContextBytes).toBe(16 * 1024 * 1024);

		// First 3 MiB derived crop fits (derived 3 <= 6 MiB, total 19 <= 20 MiB)
		const firstCrop = evaluateVisionToolResult(state, {
			toolName: "show_image",
			input: { paths: ["/tmp/crop_big_1.png"] },
			content: [img(61, 3 * 1024 * 1024)],
		});
		expect(firstCrop.blockedCropBudget).toBe(false);
		// Second 2 MiB derived crop breaches total 20 MiB cap (21 > 20 MiB)
		const overTotal = evaluateVisionToolResult(state, {
			toolName: "show_image",
			input: { paths: ["/tmp/crop_big_2.png"] },
			content: [img(62, 2 * 1024 * 1024)],
		});
		expect(overTotal.blockedCropBudget).toBe(true);
		expect(MAX_TURN_TOTAL_IMAGE_BYTES).toBe(20 * 1024 * 1024);
		expect(MAX_TURN_DERIVED_IMAGE_BYTES).toBe(6 * 1024 * 1024);

		// Fresh turn: single 7 MiB derived crop exceeds 6 MiB derived cap
		const fresh = createVisionTurnState();
		const overDerived = evaluateVisionToolResult(fresh, {
			toolName: "show_image",
			input: { paths: ["/tmp/crop_huge.png"] },
			content: [img(71, 7 * 1024 * 1024)],
		});
		expect(overDerived.blockedCropBudget).toBe(true);
	});

	it("still aligns genuine /tmp -> /private/tmp and relative -> absolute attachedPaths", () => {
		const state = createVisionTurnState();
		const res = evaluateVisionToolResult(state, {
			toolName: "show_image",
			input: { paths: ["/tmp/crop_skip.png", "results/fig1.png", "/tmp/crop_real.png"] },
			details: { attachedPaths: ["/workspace/results/fig1.png", "/private/tmp/crop_real.png"] },
			content: [img(81), img(82)],
		});
		expect(res.modified).toBe(false);
		expect(state.originalContextImages).toBe(1);
		expect(state.derivedCropCount).toBe(1);
	});
});

describe("vision-budget guard R2 traversal ReDoS and temp-alias alignment", () => {
	it("handles deeply repeated relative ../ segments in linear time", () => {
		const state = createVisionTurnState();
		const deepRel = `${"../".repeat(20_000)}x.png`;
		const t0 = performance.now();
		const res = evaluateVisionToolResult(state, {
			toolName: "show_image",
			input: { paths: [deepRel] },
			content: [img(90)],
		});
		expect(performance.now() - t0).toBeLessThan(500);
		expect(res.blockedCropBudget).toBe(false);
		expect(state.derivedCropCount).toBe(0);
		expect(state.originalContextImages).toBe(1);
	});

	it("aligns ../../../tmp crops with /private/tmp attachedPaths after a skipped oversized image", () => {
		const state = createVisionTurnState();
		const res = evaluateVisionToolResult(state, {
			toolName: "show_image",
			input: {
				paths: [
					"results/oversized_skipped.png",
					"../../../tmp/crop_1.png",
					"../../../tmp/crop_2.png",
					"../../../tmp/crop_3.png",
					"../../../tmp/crop_4.png",
				],
			},
			details: {
				attachedPaths: [
					"/private/tmp/crop_1.png",
					"/private/tmp/crop_2.png",
					"/private/tmp/crop_3.png",
					"/private/tmp/crop_4.png",
				],
			},
			content: [img(91), img(92), img(93), img(94)],
		});
		expect(res.blockedCropBudget).toBe(true);
		expect(state.derivedCropCount).toBe(3);
		expect(state.originalContextImages).toBe(0);
		expect(res.content?.filter((b) => b.type === "image")).toHaveLength(3);
	});
});
