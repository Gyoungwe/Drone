import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { byteRange, MobileAssets } from "./mobile-asset";
import { bootMobileScript, walkEls } from "./mobile-web-test-harness";
import type { MobileLinkPersisted } from "./policy";
import { MobileGatewayServer } from "./server";

const activeServers: MobileGatewayServer[] = [];

afterEach(async () => {
	while (activeServers.length > 0) {
		await activeServers.pop()?.close();
	}
});

function createStore(initial: MobileLinkPersisted) {
	let state = structuredClone(initial);
	return {
		getState: () => state,
		async read() {
			return structuredClone(state);
		},
		async update(mutate: (old: MobileLinkPersisted) => MobileLinkPersisted) {
			state = structuredClone(mutate(structuredClone(state)));
			return structuredClone(state);
		},
	};
}

async function startAssetGateway(root: string, fileNames: string[]) {
	const store = createStore({
		enabled: true,
		accessMode: "readonly",
		port: 0,
		pairingCode: "123456",
		pairingExpiresAt: Date.now() + 60_000,
		devices: [],
	});
	const gw = new MobileGatewayServer({
		store,
		invokeRpc: async (method) =>
			method === "workspace.listFiles" ? fileNames.map((name) => ({ name, kind: "file" })) : [],
		host: "127.0.0.1",
		portOverride: 0,
	});
	activeServers.push(gw);
	await gw.sync(store.getState());
	const addr = gw.getAddress();
	if (!addr) throw new Error("Missing bound address");
	const baseUrl = `http://127.0.0.1:${addr.port}`;
	const pairRes = await fetch(`${baseUrl}/api/pair`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ code: "123456", deviceName: "iPhone 16 Pro" }),
	});
	const token = /drone_mobile_sid=([^;]+)/.exec(pairRes.headers.get("set-cookie") ?? "")?.[1] ?? "";
	return { baseUrl, cookie: `drone_mobile_sid=${token}`, root };
}

async function signViaRpc(baseUrl: string, cookie: string, root: string, path: string) {
	const res = await fetch(`${baseUrl}/api/rpc`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Cookie: cookie },
		body: JSON.stringify({ method: "mobile.signAsset", args: [{ path, projectCwd: root }] }),
	});
	expect(res.status).toBe(200);
	const body = (await res.json()) as { data: { url: string; downloadUrl: string; previewKind: string } };
	return body.data;
}

describe("MobileAssets signing, boundary & security", () => {
	it("rejects dotfiles, secrets, traversal, and symlink escapes", async () => {
		const root = mkdtempSync(join(tmpdir(), "mobile-asset-sec-"));
		try {
			const files = [".env", ".env.local", "id_rsa", "credentials.json", "test.pem", "foo.key", "escape"];
			const assets = new MobileAssets(async () => files.map((name) => ({ name, kind: "file" })));
			const sign = (path: string) => assets.sign({ projectCwd: root, path }, "phone-hash");

			for (const name of [".env", ".env.local", "id_rsa", "credentials.json", "test.pem", "foo.key"]) {
				writeFileSync(join(root, name), "secret");
				await expect(sign(name)).rejects.toThrow();
			}
			mkdirSync(join(root, ".ssh"), { recursive: true });
			writeFileSync(join(root, ".ssh", "id_ed25519"), "secret");
			await expect(sign(".ssh/id_ed25519")).rejects.toThrow();

			symlinkSync(tmpdir(), join(root, "escape"));
			await expect(sign("escape")).rejects.toThrow();
			await expect(sign("../outside")).rejects.toThrow();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("downgrades executable MIME types and enforces device, signature, and TTL", async () => {
		const root = mkdtempSync(join(tmpdir(), "mobile-asset-mime-"));
		try {
			const files = ["index.html", "diagram.svg", "app.ts"];
			const assets = new MobileAssets(async () => files.map((name) => ({ name, kind: "file" })));
			const sign = (path: string) => assets.sign({ projectCwd: root, path }, "phone-hash");

			writeFileSync(join(root, "index.html"), "<script>alert(1)</script>");
			writeFileSync(join(root, "diagram.svg"), "<svg onload=alert(1)></svg>");
			writeFileSync(join(root, "app.ts"), "export const x = 1;\n");

			const htmlAsset = await sign("index.html");
			expect(htmlAsset.previewKind).toBe("binary");
			expect(htmlAsset.mimeType).toBe("application/octet-stream");

			const svgAsset = await sign("diagram.svg");
			expect(svgAsset.previewKind).toBe("binary");
			expect(svgAsset.mimeType).toBe("application/octet-stream");

			const codeAsset = await sign("app.ts");
			expect(codeAsset.previewKind).toBe("code");
			expect(codeAsset.mimeType).toBe("text/plain; charset=utf-8");

			expect(assets.verify(htmlAsset.url, "phone-hash")).toBeTruthy();
			expect(() => assets.verify(`${htmlAsset.url}x`, "phone-hash")).toThrow();
			expect(() => assets.verify(htmlAsset.url, "other-device")).toThrow();
			expect(() => assets.verify(htmlAsset.url, "phone-hash", Date.now() + 901_000)).toThrow();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("parses byte ranges safely", () => {
		expect(byteRange("bytes=-4", 10)).toEqual([6, 9]);
		expect(byteRange("bytes=1-20", 10)).toEqual([1, 9]);
		expect(byteRange("bytes=10-", 10)).toBeNull();
		expect(byteRange("bytes=-", 10)).toBeNull();
		expect(byteRange("bytes=0-0", 0)).toBeNull();
	});
});

describe("MobileAssets HTTP streaming", () => {
	it("streams signed assets over HTTP with auth, Range, download, and CSP headers", async () => {
		const root = mkdtempSync(join(tmpdir(), "mobile-gw-asset-"));
		try {
			writeFileSync(join(root, "report.md"), "# Title\nHello world\n");
			writeFileSync(join(root, "survey.pdf"), "%PDF-1.4\n%demo\n");
			const { baseUrl, cookie } = await startAssetGateway(root, ["report.md", "survey.pdf"]);
			const signed = await signViaRpc(baseUrl, cookie, root, "report.md");
			expect(signed.previewKind).toBe("markdown");
			expect((await fetch(`${baseUrl}${signed.url}`)).status).toBe(401);

			const okRes = await fetch(`${baseUrl}${signed.url}`, { headers: { Cookie: cookie } });
			expect(okRes.status).toBe(200);
			expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
			expect(okRes.headers.get("cache-control")).toBe("private, no-store");
			expect(okRes.headers.get("content-security-policy")).toContain("sandbox");
			expect(await okRes.text()).toContain("# Title");

			const rangeRes = await fetch(`${baseUrl}${signed.url}`, {
				headers: { Cookie: cookie, Range: "bytes=0-6" },
			});
			expect(rangeRes.status).toBe(206);
			expect(await rangeRes.text()).toBe("# Title");

			const badRange = await fetch(`${baseUrl}${signed.url}`, {
				headers: { Cookie: cookie, Range: "bytes=999-1000" },
			});
			expect(badRange.status).toBe(416);

			const dlRes = await fetch(`${baseUrl}${signed.downloadUrl}`, { headers: { Cookie: cookie } });
			expect(dlRes.headers.get("content-disposition")).toContain("attachment;");

			const pdfSigned = await signViaRpc(baseUrl, cookie, root, "survey.pdf");
			const pdfRes = await fetch(`${baseUrl}${pdfSigned.url}`, { headers: { Cookie: cookie } });
			expect(pdfRes.headers.get("content-type")).toBe("application/pdf");
			expect(pdfRes.headers.get("content-security-policy")).toBe(
				"default-src 'none'; frame-ancestors 'self'",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

function mockSignAssetResponse(path: string) {
	if (path.endsWith(".md")) {
		return {
			url: "/api/mobile-asset/md",
			downloadUrl: "/api/mobile-asset/md?download=1",
			mimeType: "text/plain; charset=utf-8",
			previewKind: "markdown",
			fileName: "report.md",
			sizeBytes: 64,
		};
	}
	if (path.endsWith(".csv")) {
		return {
			url: "/api/mobile-asset/csv",
			downloadUrl: "/api/mobile-asset/csv?download=1",
			mimeType: "text/plain; charset=utf-8",
			previewKind: "table",
			fileName: "summary.csv",
			sizeBytes: 42,
		};
	}
	if (path.endsWith(".png")) {
		return {
			url: "/api/mobile-asset/png",
			downloadUrl: "/api/mobile-asset/png?download=1",
			mimeType: "image/png",
			previewKind: "image",
			fileName: "forest.png",
			sizeBytes: 1024,
		};
	}
	return {
		url: "/api/mobile-asset/pdf",
		downloadUrl: "/api/mobile-asset/pdf?download=1",
		mimeType: "application/pdf",
		previewKind: "pdf",
		fileName: "survey.pdf",
		sizeBytes: 2048,
	};
}

describe("mobile web path chips & multi-format preview", () => {
	it("extracts host file path chips in chat and opens Markdown / CSV / image / PDF previews", async () => {
		const { getEl, rpcCalls } = await bootMobileScript(
			(method, args) => {
				if (method === "sessions.list") return [{ id: "s-1", title: "北坡样地", cwd: "/work/forest" }];
				if (method === "sessions.get") {
					return {
						meta: { id: "s-1", title: "北坡样地", cwd: "/work/forest" },
						messages: [
							{
								id: "m-1",
								role: "assistant",
								content:
									"简报见 report.md，数据见 results/summary.csv，分布图见 /work/forest/forest.png 与 survey.pdf",
							},
						],
					};
				}
				if (method === "mobile.signAsset")
					return mockSignAssetResponse(String(((args[0] ?? {}) as { path?: string }).path ?? ""));
				return [];
			},
			{
				"/api/mobile-asset/md": "# 样地报告\n\n<script>alert(1)</script>\n\n- 海拔 1800m",
				"/api/mobile-asset/csv": "zone,species\nmid,24\nridge,12\n",
			},
		);

		const chips = walkEls(getEl("chat-feed")).filter(
			(n) => n.tag === "button" && n.className === "file-chip",
		);
		expect(chips.length).toBe(4);

		chips[0]?.click();
		await new Promise((r) => setTimeout(r, 15));
		expect(walkEls(getEl("file-sheet-body")).some((n) => n.tag === "h1")).toBe(true);
		expect(walkEls(getEl("file-sheet-body")).some((n) => n.tag === "script")).toBe(false);

		chips[1]?.click();
		await new Promise((r) => setTimeout(r, 15));
		expect(walkEls(getEl("file-sheet-body")).some((n) => n.tag === "th" && n.textContent === "species")).toBe(
			true,
		);
		expect(walkEls(getEl("file-sheet-body")).some((n) => n.tag === "td" && n.textContent === "24")).toBe(
			true,
		);

		chips[2]?.click();
		await new Promise((r) => setTimeout(r, 15));
		expect(
			walkEls(getEl("file-sheet-body"))
				.find((n) => n.tag === "img")
				?.getAttribute("src"),
		).toBe("/api/mobile-asset/png");

		chips[3]?.click();
		await new Promise((r) => setTimeout(r, 15));
		expect(
			walkEls(getEl("file-sheet-body"))
				.find((n) => n.tag === "iframe")
				?.getAttribute("src"),
		).toBe("/api/mobile-asset/pdf");
		expect(rpcCalls.filter((c) => c.method === "mobile.signAsset").length).toBe(4);
	});
});
