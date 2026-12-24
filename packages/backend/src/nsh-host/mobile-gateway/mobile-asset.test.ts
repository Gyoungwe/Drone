import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bootMobileScript, walkEls } from "../../../test/helpers/mobile-web-test-harness";
import { byteRange, MobileAssets } from "./mobile-asset";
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
	it("rejects dotfiles, secrets, and dot-directory projectCwd bypasses", async () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mobile-asset-sec-")));
		try {
			const files = [
				".env",
				".env.local",
				"id_rsa",
				"credentials.json",
				"aws_credentials.json",
				"authorized_keys",
				"test.pem",
				"foo.key",
				"config",
			];
			const assets = new MobileAssets(async () => files.map((name) => ({ name, kind: "file" })));
			const sign = (path: string, projectCwd: string | undefined = root) =>
				assets.sign(projectCwd === undefined ? { path } : { projectCwd, path }, "phone-hash");

			for (const name of [
				".env",
				".env.local",
				"id_rsa",
				"credentials.json",
				"aws_credentials.json",
				"authorized_keys",
				"test.pem",
				"foo.key",
			]) {
				writeFileSync(join(root, name), "secret");
				await expect(sign(name)).rejects.toThrow();
			}
			for (const variant of [".ENV", "ID_RSA", "cert.PEM", "foo.key."]) {
				await expect(sign(variant)).rejects.toThrow();
			}
			mkdirSync(join(root, ".ssh"), { recursive: true });
			writeFileSync(join(root, ".ssh", "id_ed25519"), "secret");
			writeFileSync(join(root, ".ssh", "config"), "Host prod");
			await expect(sign(".ssh/id_ed25519")).rejects.toThrow();
			await expect(sign("config", join(root, ".ssh"))).rejects.toThrow();

			mkdirSync(join(root, ".git"), { recursive: true });
			writeFileSync(join(root, ".git", "config"), "[remote]");
			await expect(sign(".git/config")).rejects.toThrow();
			await expect(sign("config", join(root, ".git"))).rejects.toThrow();
			await expect(sign(join(root, ".git", "config"), undefined)).rejects.toThrow();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("MobileAssets traversal, symlinks & alias prefix", () => {
	it("rejects traversal, symlinks, control chars, and allows canonical alias prefix", async () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mobile-asset-path-")));
		try {
			const files = ["escape", "dangling.md", "link-env.txt", "report.md"];
			const assets = new MobileAssets(async () => files.map((name) => ({ name, kind: "file" })));
			const sign = (path: string) => assets.sign({ projectCwd: root, path }, "phone-hash");

			writeFileSync(join(root, ".env"), "secret");
			writeFileSync(join(root, "report.md"), "# ok");
			symlinkSync(tmpdir(), join(root, "escape"));
			symlinkSync(join(root, "missing-target"), join(root, "dangling.md"));
			symlinkSync(join(root, ".env"), join(root, "link-env.txt"));
			for (const bad of [
				"escape",
				"dangling.md",
				"link-env.txt",
				"../outside",
				"%2e%2e/outside",
				"..\\outside",
				"C:\\Windows\\win.ini",
				"report.md\0.txt",
				"report.md\r\nX-Inject: 1",
			]) {
				await expect(sign(bad)).rejects.toThrow();
			}
			const canonicalRoot = (realpathSync.native ?? realpathSync)(root);
			expect((await sign(join(canonicalRoot, "report.md"))).previewKind).toBe("markdown");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("MobileAssets MIME, HMAC & byteRange", () => {
	it("downgrades executable MIME types and enforces device, signature, and TTL", async () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mobile-asset-mime-")));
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
		expect(byteRange("bytes=-0", 10)).toBeNull();
		expect(byteRange("bytes=5-2", 10)).toBeNull();
		expect(byteRange("bytes=-5--1", 10)).toBeNull();
		expect(byteRange("bytes=0-1, 2-3", 10)).toBeNull();
		expect(byteRange(`bytes=0-${"9".repeat(40)}`, 10)).toBeNull();
		expect(byteRange("bytes=0-0", 0)).toBeNull();
	});
});

describe("MobileAssets HTTP streaming", () => {
	it("streams signed assets over HTTP with auth, Range, download, and CSP headers", async () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mobile-gw-asset-")));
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
			expect(pdfRes.headers.get("referrer-policy")).toBe("no-referrer");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("blocks cross-device replay and isolates malicious HTML/filename headers over HTTP", async () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mobile-gw-sec-")));
		try {
			const evilName = process.platform === "win32" ? "evil'name(1);.html" : 'evil"name(1);.html';
			writeFileSync(join(root, "report.md"), "# Safe\n");
			writeFileSync(join(root, evilName), "<script>alert(1)</script>");
			const { baseUrl, cookie } = await startAssetGateway(root, ["report.md", evilName]);
			const signed = await signViaRpc(baseUrl, cookie, root, "report.md");

			const headRes = await fetch(`${baseUrl}${signed.url}`, { method: "HEAD", headers: { Cookie: cookie } });
			expect(headRes.status).toBe(200);
			expect(await headRes.text()).toBe("");

			const pair2 = await fetch(`${baseUrl}/api/pair`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ code: "123456", deviceName: "Second Phone" }),
			});
			const token2 = /drone_mobile_sid=([^;]+)/.exec(pair2.headers.get("set-cookie") ?? "")?.[1] ?? "";
			const crossDev = await fetch(`${baseUrl}${signed.url}`, {
				headers: { Cookie: `drone_mobile_sid=${token2}` },
			});
			expect(crossDev.status).toBe(404);
			expect(crossDev.headers.get("cache-control")).toBe("private, no-store");

			const evilSigned = await signViaRpc(baseUrl, cookie, root, evilName);
			const evilRes = await fetch(`${baseUrl}${evilSigned.url}`, { headers: { Cookie: cookie } });
			expect(evilRes.headers.get("content-type")).toBe("application/octet-stream");
			expect(evilRes.headers.get("content-disposition")).toMatch(
				/^attachment; filename="[^"]+"; filename\*=/,
			);
			expect(evilRes.headers.get("content-security-policy")).toContain("sandbox");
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
				"/api/mobile-asset/md":
					"# 样地报告\n\n<script>alert(1)</script>\n<img src=x onerror=alert(1)>\n[bad](javascript:alert(1)) [ok](https://example.com)\n\n- 海拔 1800m",
				"/api/mobile-asset/csv": "zone,species\n<script>alert(1)</script>,24\nridge,12\n",
			},
		);

		getEl("btn-sessions").click();
		walkEls(getEl("session-sheet-body"))
			.find((n) => n.className.startsWith("list-row"))
			?.click();
		await new Promise((r) => setTimeout(r, 15));
		const chips = walkEls(getEl("chat-feed")).filter((n) => n.className === "file-chip");
		expect(chips.length).toBe(4);

		chips[0]?.click();
		await new Promise((r) => setTimeout(r, 15));
		const mdNodes = walkEls(getEl("file-sheet-body"));
		expect(mdNodes.some((n) => n.tag === "h1")).toBe(true);
		expect(mdNodes.some((n) => n.tag === "script" || n.tag === "img")).toBe(false);
		const links = mdNodes.filter((n) => n.tag === "a");
		expect(links.length).toBe(1);
		expect(links[0]?.getAttribute("href")).toBe("https://example.com");

		chips[1]?.click();
		await new Promise((r) => setTimeout(r, 15));
		const csvNodes = walkEls(getEl("file-sheet-body"));
		expect(csvNodes.some((n) => n.tag === "th" && n.textContent === "species")).toBe(true);
		expect(csvNodes.some((n) => n.tag === "td" && n.textContent === "<script>alert(1)</script>")).toBe(true);
		expect(csvNodes.some((n) => n.tag === "script")).toBe(false);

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
