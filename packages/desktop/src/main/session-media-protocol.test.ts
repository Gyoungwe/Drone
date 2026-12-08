import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSessionMediaHandler, SESSION_MEDIA_PROTOCOL } from "./session-media-protocol";

describe("session-media-protocol", () => {
	let agentDir: string;
	let mediaDir: string;
	let handler: (request: Request) => Promise<Response>;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "drone-media-proto-"));
		mediaDir = join(agentDir, "drone", "session-media");
		mkdirSync(mediaDir, { recursive: true });
		handler = createSessionMediaHandler(() => agentDir);
	});

	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("serves valid SHA-256 media files with exact MIME and immutable cache headers", async () => {
		const id = `${"a".repeat(64)}.png`;
		const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
		writeFileSync(join(mediaDir, id), payload);

		const res = await handler(new Request(`${SESSION_MEDIA_PROTOCOL}://media/${id}`));
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/png");
		expect(res.headers.get("cache-control")).toContain("immutable");
		expect(Buffer.from(await res.arrayBuffer()).equals(payload)).toBe(true);
	});

	it("rejects non-GET methods with 405", async () => {
		const id = `${"b".repeat(64)}.png`;
		const res = await handler(new Request(`${SESSION_MEDIA_PROTOCOL}://media/${id}`, { method: "POST" }));
		expect(res.status).toBe(405);
	});

	it("rejects invalid filenames and path traversal with 400", async () => {
		const badUrls = [
			`${SESSION_MEDIA_PROTOCOL}://media/../secret.png`,
			`${SESSION_MEDIA_PROTOCOL}://media/%2e%2e%2fsecret.png`,
			`${SESSION_MEDIA_PROTOCOL}://media/not-a-hash.png`,
			`${SESSION_MEDIA_PROTOCOL}://media/${"A".repeat(64)}.png`,
			`${SESSION_MEDIA_PROTOCOL}://media/${"c".repeat(64)}.svg`,
			`${SESSION_MEDIA_PROTOCOL}://other-host/${"c".repeat(64)}.png`,
		];
		for (const url of badUrls) {
			const res = await handler(new Request(url));
			expect(res.status).toBe(400);
		}
	});

	it("rejects symlinks with 403", async () => {
		const secret = join(agentDir, "secret.png");
		writeFileSync(secret, "secret");
		const id = `${"d".repeat(64)}.png`;
		try {
			symlinkSync(secret, join(mediaDir, id));
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) return;
			throw error;
		}

		const res = await handler(new Request(`${SESSION_MEDIA_PROTOCOL}://media/${id}`));
		expect(res.status).toBe(403);
	});

	it("returns 404 for missing valid SHA-256 media file", async () => {
		const id = `${"e".repeat(64)}.webp`;
		const res = await handler(new Request(`${SESSION_MEDIA_PROTOCOL}://media/${id}`));
		expect(res.status).toBe(404);
	});
});
