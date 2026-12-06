import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decodeUtf8Text, downloadHttps, type HttpsDownloadFetcher, parseHttpsUrl } from "./https-download";

function serve(routes: Record<string, () => Response>): HttpsDownloadFetcher & { calls: string[] } {
	const calls: string[] = [];
	const fetcher = async (url: string) => {
		calls.push(url);
		const route = routes[url];
		return route ? route() : new Response("missing", { status: 404 });
	};
	return Object.assign(fetcher, { calls });
}

const options = { maxBytes: 64, accept: "text/plain" };

describe("downloadHttps", () => {
	it("returns bytes, final URL after an https redirect, and the SHA-256", async () => {
		const fetcher = serve({
			"https://example.test/a": () =>
				new Response(null, { status: 302, headers: { location: "https://cdn.example.test/b" } }),
			"https://cdn.example.test/b": () => new Response("hello"),
		});
		const result = await downloadHttps("https://example.test/a", { ...options, fetcher });
		expect(result.finalUrl).toBe("https://cdn.example.test/b");
		expect(result.bytes.toString()).toBe("hello");
		expect(result.sha256).toBe(createHash("sha256").update("hello").digest("hex"));
	});

	it("rejects non-https sources, credentials and downgrade redirects", async () => {
		expect(() => parseHttpsUrl("http://example.test/a")).toThrow(/https/u);
		expect(() => parseHttpsUrl("https://user:pw@example.test/a")).toThrow(/credentials/u);
		expect(() => parseHttpsUrl("file:///etc/passwd")).toThrow(/https/u);
		const fetcher = serve({
			"https://example.test/a": () =>
				new Response(null, { status: 301, headers: { location: "http://example.test/b" } }),
		});
		await expect(downloadHttps("https://example.test/a", { ...options, fetcher })).rejects.toThrow(/https/u);
		expect(fetcher.calls).toEqual(["https://example.test/a"]);
	});

	it("enforces the byte limit and reports HTTP failures", async () => {
		const fetcher = serve({ "https://example.test/big": () => new Response("x".repeat(65)) });
		await expect(downloadHttps("https://example.test/big", { ...options, fetcher })).rejects.toThrow(
			/64-byte limit/u,
		);
		await expect(downloadHttps("https://example.test/none", { ...options, fetcher })).rejects.toThrow(
			/HTTP 404/u,
		);
	});

	it("strips sensitive headers on cross-origin redirects", async () => {
		const seen: Array<{ url: string; headers: Record<string, string> }> = [];
		const fetcher: HttpsDownloadFetcher = async (url, init) => {
			seen.push({ url, headers: init.headers });
			if (url === "https://example.test/start") {
				return new Response(null, { status: 302, headers: { location: "https://cdn.example.test/end" } });
			}
			return new Response("ok");
		};
		await downloadHttps("https://example.test/start", {
			...options,
			headers: { Authorization: "Bearer secret", "X-Api-Key": "k", "X-Custom": "keep" },
			fetcher,
		});
		expect(seen[0]?.headers.Authorization).toBe("Bearer secret");
		expect(seen[1]?.headers.Authorization).toBeUndefined();
		expect(seen[1]?.headers["X-Api-Key"]).toBeUndefined();
		expect(seen[1]?.headers["X-Custom"]).toBe("keep");
	});

	it("decodes strict UTF-8 text only", () => {
		expect(decodeUtf8Text(Buffer.from("\uFEFFok"))).toBe("ok");
		expect(() => decodeUtf8Text(Buffer.from([0xff, 0xfe, 0x00]))).toThrow();
		expect(() => decodeUtf8Text(Buffer.from("a\0b"))).toThrow(/not text/u);
	});
});
