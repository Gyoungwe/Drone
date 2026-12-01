// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UserConfig } from "electron-vite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tencilDevCsp, withTencilDev } from "./tencil-dev";
import { recordMark } from "./tencil-marks";
import { startMarkTap } from "./tencil-tap";

const CSP =
	"default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: pi-bg:";
const html = (body: string) =>
	`<head><meta\n      http-equiv="Content-Security-Policy"\n      content="${CSP}"\n    /></head><body>${body}</body>`;

describe("withTencilDev", () => {
	afterEach(() => vi.unstubAllEnvs());
	const config: UserConfig = { renderer: { plugins: [] } };

	it("returns the config untouched for builds and when the switch is off", async () => {
		vi.stubEnv("DRONE_TENCIL", "1");
		expect(await withTencilDev(config, "build")).toBe(config);
		vi.stubEnv("DRONE_TENCIL", "");
		expect(await withTencilDev(config, "serve")).toBe(config);
	});

	it("adds the Tencil overlay and the dev-only plugin when serving with DRONE_TENCIL=1", async () => {
		vi.stubEnv("DRONE_TENCIL", "1");
		const next = await withTencilDev(config, "serve");
		const plugins = (next.renderer?.plugins ?? []) as { name: string }[];
		const names = plugins.map((plugin) => plugin.name);
		expect(names).toEqual(["tencil", "drone-tencil-dev"]);
	});
});

describe("tencilDevCsp", () => {
	it("allows the tap port and hashes only Tencil's inline loader", () => {
		const out = tencilDevCsp(
			html('<script>load("http://x:4748/tencil.js")</script><script>other()</script>'),
			4748,
		);
		const csp = out.match(/content="([^"]*)"/)?.[1] ?? "";
		expect(csp).toContain(
			"script-src 'self' 'wasm-unsafe-eval' blob: http://localhost:4748 http://127.0.0.1:4748 'sha256-",
		);
		expect(csp.match(/'sha256-/g)).toHaveLength(1);
		expect(csp).toContain(
			"connect-src 'self' http://localhost:4748 http://127.0.0.1:4748 ws://localhost:4748",
		);
		expect(csp).toContain("img-src 'self' data: pi-bg: http://localhost:4748");
		expect(csp).not.toContain("unsafe-inline' http");
	});
});

describe("recordMark", () => {
	it("appends one JSONL line per pin and saves its screenshot next to it", () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "tencil-marks-")));
		const message = {
			type: "thread.create",
			id: "pin-1",
			pageUrl: "http://localhost:5173/",
			prompt: "间距太挤",
			context: {
				selector: "span",
				html: "<span>研究</span>",
				components: [
					{ name: "EmptyState", source: { file: "src/components/chat/EmptyState.tsx", line: 33 } },
				],
			},
			attachments: [{ name: "shot", mimeType: "image/png", dataUrl: `data:image/png;base64,${btoa("png")}` }],
		};
		recordMark(dir, JSON.stringify(message), () => undefined);
		recordMark(
			dir,
			JSON.stringify({ type: "thread.edit", threadId: "pin-1", prompt: "更挤了" }),
			() => undefined,
		);
		recordMark(dir, JSON.stringify({ type: "hello" }), () => undefined);
		const lines = readFileSync(join(dir, "marks.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatchObject({
			kind: "mark",
			note: "间距太挤",
			components: [{ name: "EmptyState", source: "src/components/chat/EmptyState.tsx:33" }],
			screenshots: [join(dir, "pin-1-1.png")],
		});
		expect(lines[1]).toMatchObject({ kind: "edit", id: "pin-1", note: "更挤了" });
		expect(readFileSync(join(dir, "pin-1-1.png"), "utf8")).toBe("png");
		expect(readdirSync(dir).sort()).toEqual(["marks.jsonl", "pin-1-1.png"]);
		rmSync(dir, { recursive: true, force: true });
	});

	it("rejects path traversal in mark id and non-image mime types", () => {
		const parent = mkdtempSync(join(tmpdir(), "tencil-marks-guard-"));
		const dir = join(parent, "marks");
		mkdirSync(dir, { recursive: true });
		const warnings: string[] = [];
		const traversal = {
			type: "thread.create",
			id: "../escaped",
			attachments: [{ name: "x", mimeType: "image/png", dataUrl: `data:image/png;base64,${btoa("bad")}` }],
		};
		const badMime = {
			type: "thread.create",
			id: "pin-2",
			attachments: [{ name: "x", mimeType: "text/html", dataUrl: `data:text/html;base64,${btoa("<svg>")}` }],
		};
		try {
			recordMark(dir, JSON.stringify(traversal), (m) => warnings.push(m));
			recordMark(dir, JSON.stringify(badMime), (m) => warnings.push(m));
			expect(existsSync(join(parent, "escaped-1.png"))).toBe(false);
			expect(existsSync(join(dir, "pin-2-1.html"))).toBe(false);
			expect(warnings.length).toBeGreaterThan(0);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});
});

describe("tencil security guards", () => {
	afterEach(() => vi.unstubAllEnvs());

	it("rejects invalid or colliding tap/daemon ports", async () => {
		const config: UserConfig = { renderer: { plugins: [] } };
		vi.stubEnv("DRONE_TENCIL", "1");
		vi.stubEnv("DRONE_TENCIL_TAP_PORT", "not-a-port");
		await expect(withTencilDev(config, "serve")).rejects.toThrow("port");
		vi.stubEnv("TENCIL_PORT", "4748");
		vi.stubEnv("DRONE_TENCIL_TAP_PORT", "4748");
		await expect(withTencilDev(config, "serve")).rejects.toThrow("port");
	});

	it("blocks cross-origin HTTP and WebSocket upgrades on the local mark tap", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tencil-tap-guard-"));
		const server = startMarkTap({
			tapPort: 0,
			daemonPort: 4747,
			dir,
			warn: () => undefined,
			devPort: () => 5173,
		});
		await new Promise<void>((resolve) => server.once("listening", resolve));
		const { port } = server.address() as AddressInfo;
		const statusOf = (headers: Record<string, string>) =>
			new Promise<number>((resolve, reject) => {
				const req = httpRequest({ host: "127.0.0.1", port, path: "/ws", headers });
				req.on("response", (res) => {
					res.resume();
					resolve(res.statusCode ?? 0);
				});
				req.on("error", reject);
				req.end();
			});
		try {
			expect(await statusOf({ Host: `127.0.0.1:${port}`, Origin: "https://evil.example" })).toBe(403);
			expect(await statusOf({ Host: "evil.example:4748" })).toBe(403);
			expect(
				await statusOf({
					Host: `127.0.0.1:${port}`,
					Connection: "Upgrade",
					Upgrade: "websocket",
					"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
					"Sec-WebSocket-Version": "13",
					Origin: "https://evil.example",
				}),
			).toBe(403);
			expect(
				await statusOf({
					Host: `127.0.0.1:${port}`,
					Connection: "Upgrade",
					Upgrade: "websocket",
					"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
					"Sec-WebSocket-Version": "13",
				}),
			).toBe(403);
		} finally {
			server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
