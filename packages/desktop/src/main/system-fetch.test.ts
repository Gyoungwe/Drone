import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

const electronMock = vi.hoisted(() => ({
	isReady: vi.fn(() => false),
	netFetch: vi.fn(async () => new Response("from-net-fetch", { status: 200 })),
	netRequest: vi.fn(),
}));

vi.mock("electron", () => ({
	app: { isReady: electronMock.isReady },
	net: { fetch: electronMock.netFetch, request: electronMock.netRequest },
}));

const { systemFetch } = await import("./system-fetch");

afterEach(() => {
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});

describe("systemFetch", () => {
	it("uses Electron net.fetch when app is ready for normal requests", async () => {
		electronMock.isReady.mockReturnValue(true);
		const globalFetch = vi.fn(async () => new Response("from-global-fetch", { status: 200 }));
		vi.stubGlobal("fetch", globalFetch);

		const res = await systemFetch(new URL("https://pi.dev/packages?type=extension"), {
			headers: { Accept: "text/html" },
		});
		expect(await res.text()).toBe("from-net-fetch");
		expect(electronMock.netFetch).toHaveBeenCalledWith("https://pi.dev/packages?type=extension", {
			headers: { Accept: "text/html" },
		});
		expect(electronMock.netRequest).not.toHaveBeenCalled();
		expect(globalFetch).not.toHaveBeenCalled();
	});

	it("routes redirect:'manual' through net.request and returns 3xx responses with Location", async () => {
		electronMock.isReady.mockReturnValue(true);
		const abort = vi.fn();
		const setHeader = vi.fn();
		electronMock.netRequest.mockImplementation(() => {
			const req = Object.assign(new EventEmitter(), {
				setHeader,
				abort,
				end: () => {
					queueMicrotask(() => {
						req.emit("redirect", 302, "GET", "https://objects.githubusercontent.com/tarball.tgz", {
							location: ["https://objects.githubusercontent.com/tarball.tgz"],
						});
					});
				},
			});
			return req;
		});

		const res = await systemFetch("https://codeload.github.com/org/repo/tar.gz/HEAD", {
			redirect: "manual",
			headers: { Accept: "application/octet-stream" },
		});
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe("https://objects.githubusercontent.com/tarball.tgz");
		expect(abort).toHaveBeenCalledOnce();
		expect(setHeader).toHaveBeenCalledWith("accept", "application/octet-stream");
		expect(electronMock.netFetch).not.toHaveBeenCalled();
	});

	it("streams 200 responses through net.request when redirect:'manual' does not redirect", async () => {
		electronMock.isReady.mockReturnValue(true);
		electronMock.netRequest.mockImplementation(() => {
			const req = Object.assign(new EventEmitter(), {
				setHeader: vi.fn(),
				abort: vi.fn(),
				end: () => {
					queueMicrotask(() => {
						const incoming = Object.assign(new EventEmitter(), {
							statusCode: 200,
							headers: { "content-type": "application/json" },
						});
						req.emit("response", incoming);
						queueMicrotask(() => {
							incoming.emit("data", Buffer.from('{"ok":true}'));
							incoming.emit("end");
						});
					});
				},
			});
			return req;
		});

		const res = await systemFetch("https://example.com/manifest.json", { redirect: "manual" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
	});

	it("falls back to globalThis.fetch when Electron app is not ready", async () => {
		electronMock.isReady.mockReturnValue(false);
		const globalFetch = vi.fn(async () => new Response("from-global-fetch", { status: 200 }));
		vi.stubGlobal("fetch", globalFetch);

		const res = await systemFetch("https://api.github.com/repos/GPTomics/bioSkills/commits/main");
		expect(await res.text()).toBe("from-global-fetch");
		expect(globalFetch).toHaveBeenCalledOnce();
		expect(electronMock.netFetch).not.toHaveBeenCalled();
		expect(electronMock.netRequest).not.toHaveBeenCalled();
	});
});
