import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { toSessionMessages } from "./messages";
import {
	externalizeDisplayImage,
	parseImageDimensions,
	resolveSessionMediaPath,
	SESSION_MEDIA_MIN_BYTES,
	sessionMediaDir,
} from "./session-media";

function makeFakePng(width: number, height: number, totalBytes: number): Buffer {
	const buf = Buffer.alloc(Math.max(32, totalBytes), 0x42);
	// PNG signature + IHDR chunk length/type + width/height
	buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
	buf.writeUInt32BE(13, 8);
	buf.write("IHDR", 12, "ascii");
	buf.writeUInt32BE(width, 16);
	buf.writeUInt32BE(height, 20);
	return buf;
}

describe("session-media", () => {
	let agentDir: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "drone-session-media-"));
	});

	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("externalizes large display images into <agentDir>/drone/session-media and never writes sessions/", () => {
		const png = makeFakePng(1280, 720, SESSION_MEDIA_MIN_BYTES + 1024);
		const result = externalizeDisplayImage(
			{ data: png.toString("base64"), mimeType: "image/png" },
			{ agentDir },
		);

		expect(result.data).toBe("");
		expect(result.mimeType).toBe("image/png");
		expect(result.mediaId).toMatch(/^[0-9a-f]{64}\.png$/);
		expect(result.width).toBe(1280);
		expect(result.height).toBe(720);

		const mediaDir = sessionMediaDir(agentDir);
		expect(mediaDir).toBe(join(agentDir, "drone", "session-media"));
		const writtenFile = join(mediaDir, result.mediaId ?? "");
		expect(existsSync(writtenFile)).toBe(true);
		expect(existsSync(join(agentDir, "sessions"))).toBe(false);
		if (process.platform !== "win32") {
			expect(statSync(mediaDir).mode & 0o777).toBe(0o700);
			expect(statSync(writtenFile).mode & 0o777).toBe(0o600);
		}
	});

	it("deduplicates identical display images by SHA-256", () => {
		const png = makeFakePng(640, 480, SESSION_MEDIA_MIN_BYTES + 2048);
		const b64 = png.toString("base64");
		const first = externalizeDisplayImage({ data: b64, mimeType: "image/png" }, { agentDir });
		const second = externalizeDisplayImage({ data: b64, mimeType: "image/png" }, { agentDir });

		expect(first.mediaId).toBe(second.mediaId);
		expect(readdirSync(sessionMediaDir(agentDir))).toHaveLength(1);
	});

	it("keeps small images inline without writing to disk", () => {
		const small = makeFakePng(64, 64, 1024);
		const b64 = small.toString("base64");
		const result = externalizeDisplayImage({ data: b64, mimeType: "image/png" }, { agentDir });

		expect(result.mediaId).toBeUndefined();
		expect(result.data).toBe(b64);
		expect(existsSync(sessionMediaDir(agentDir))).toBe(false);
	});
});

describe("session-media integration & security", () => {
	let agentDir: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "drone-session-media-sec-"));
	});

	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("keeps user attachments untouched while externalizing show_image tool results", () => {
		const largePng = makeFakePng(800, 600, SESSION_MEDIA_MIN_BYTES + 512).toString("base64");
		const messages = toSessionMessages(
			[
				{
					role: "user",
					content: [
						{ type: "text", text: "analyze this" },
						{ type: "image", data: largePng, mimeType: "image/png" },
					],
					timestamp: 1000,
				},
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "tc-1", name: "show_image", arguments: { path: "plot.png" } }],
					timestamp: 1001,
				},
				{
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "show_image",
					content: [{ type: "text", text: "shown" }],
					details: { images: [{ data: largePng, mimeType: "image/png" }], paths: ["plot.png"] },
					timestamp: 1002,
				},
			],
			{ mediaAgentDir: agentDir },
		);

		const userMsg = messages.find((m) => m.role === "user");
		expect(userMsg?.role).toBe("user");
		if (userMsg?.role === "user") {
			expect(userMsg.images[0]?.data).toBe(largePng);
			expect(userMsg.images[0]?.mediaId).toBeUndefined();
		}

		const imageMsg = messages.find((m) => m.role === "image");
		expect(imageMsg?.role).toBe("image");
		if (imageMsg?.role === "image") {
			expect(imageMsg.images[0]?.data).toBe("");
			expect(imageMsg.images[0]?.mediaId).toMatch(/^[0-9a-f]{64}\.png$/);
			expect(imageMsg.images[0]?.width).toBe(800);
			expect(imageMsg.images[0]?.height).toBe(600);
		}
	});

	it("rejects invalid filenames, path traversal, and symlinks", () => {
		const mediaDir = sessionMediaDir(agentDir);
		mkdirSync(mediaDir, { recursive: true });
		const outsideFile = join(agentDir, "secret.png");
		writeFileSync(outsideFile, "secret");
		const fakeHash = "a".repeat(64);
		const symlinkName = `${fakeHash}.png`;
		let symlinkCreated = false;
		try {
			symlinkSync(outsideFile, join(mediaDir, symlinkName));
			symlinkCreated = true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw error;
		}

		expect(resolveSessionMediaPath("../secret.png", agentDir)).toBeNull();
		expect(resolveSessionMediaPath("not-a-sha.png", agentDir)).toBeNull();
		expect(resolveSessionMediaPath(`${"A".repeat(64)}.png`, agentDir)).toBeNull();
		if (symlinkCreated) expect(resolveSessionMediaPath(symlinkName, agentDir)).toBeNull();
	});

	it("parses PNG dimensions from buffer header", () => {
		const png = makeFakePng(1024, 768, 64);
		expect(parseImageDimensions(png, "image/png")).toEqual({ width: 1024, height: 768 });
	});
});
