import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
	collectAllowedGatewayHosts,
	type MobileLinkPersisted,
	validateFetchSite,
	validateGatewayHost,
} from "./policy";
import { MobileGatewayServer } from "./server";

const activeServers: MobileGatewayServer[] = [];

afterEach(async () => {
	while (activeServers.length > 0) {
		await activeServers.pop()?.close();
	}
});

function createMemoryStore(initial: MobileLinkPersisted) {
	let state: MobileLinkPersisted = structuredClone(initial);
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

function makeIface(address: string, family: "IPv4" | "IPv6", internal = false): NetworkInterfaceInfo {
	if (family === "IPv4") {
		return {
			address,
			netmask: "255.255.255.0",
			family: "IPv4",
			mac: "00:00:00:00:00:00",
			internal,
			cidr: `${address}/24`,
		};
	}
	return {
		address,
		netmask: "ffff:ffff:ffff:ffff::",
		family: "IPv6",
		mac: "00:00:00:00:00:00",
		internal,
		cidr: `${address}/64`,
		scopeid: 0,
	};
}

async function rawRequest(options: {
	port: number;
	method?: string;
	path: string;
	headers?: Record<string, string>;
	body?: string;
	omitHost?: boolean;
}): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				host: "127.0.0.1",
				port: options.port,
				method: options.method ?? "GET",
				path: options.path,
				headers: options.headers,
				setHost:
					!options.omitHost && !(options.headers && ("Host" in options.headers || "host" in options.headers)),
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					resolve({
						status: res.statusCode ?? 0,
						body: Buffer.concat(chunks).toString("utf8"),
						headers: res.headers,
					});
				});
			},
		);
		req.on("error", reject);
		if (options.body) req.write(options.body);
		req.end();
	});
}

async function startTestGateway() {
	const store = createMemoryStore({
		enabled: true,
		accessMode: "readonly",
		port: 0,
		pairingCode: "482913",
		pairingExpiresAt: Date.now() + 60_000,
		devices: [],
	});
	const gw = new MobileGatewayServer({
		store,
		invokeRpc: async () => [{ id: "s-1" }],
		host: "127.0.0.1",
		portOverride: 0,
	});
	activeServers.push(gw);
	await gw.sync(store.getState());
	const addr = gw.getAddress();
	if (!addr) throw new Error("Expected bound gateway address");

	const pairRes = await fetch(`http://127.0.0.1:${addr.port}/api/pair`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ code: "482913", deviceName: "iPhone 16 Pro" }),
	});
	const setCookie = pairRes.headers.get("set-cookie") ?? "";
	const token = /drone_mobile_sid=([^;]+)/.exec(setCookie)?.[1] ?? "";
	return { port: addr.port, cookie: `drone_mobile_sid=${token}` };
}

describe("validateGatewayHost & validateFetchSite unit guards", () => {
	const mockIfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
		lo0: [makeIface("127.0.0.1", "IPv4", true), makeIface("::1", "IPv6", true)],
		en0: [makeIface("192.168.1.20", "IPv4"), makeIface("fe80::1%en0", "IPv6")],
		utun4: [makeIface("10.126.126.8", "IPv4"), makeIface("fd00::42", "IPv6")],
	};
	const allowed = collectAllowedGatewayHosts(mockIfaces);

	it("allows loopback, LAN, EasyTier, and IPv6 hosts with exact bound port", () => {
		for (const host of [
			"localhost:8787",
			"LOCALHOST:8787",
			"127.0.0.1:8787",
			"[::1]:8787",
			"[0:0:0:0:0:0:0:1]:8787",
			"192.168.1.20:8787",
			"10.126.126.8:8787",
			"[fe80::1]:8787",
			"[fd00::42]:8787",
		]) {
			expect(validateGatewayHost(host, allowed, 8787)).toEqual({ ok: true });
		}
		expect(validateGatewayHost("[::1]:8787", new Set(["[::1]"]), 8787)).toEqual({ ok: true });
		expect(validateGatewayHost("localhost", allowed, 80)).toEqual({ ok: true });
	});

	it("rejects rebinding domains, missing/multi/malformed Host, and wrong ports", () => {
		const rejected: Array<string | readonly string[] | undefined> = [
			undefined,
			"",
			"rebind.evil:8787",
			"evil.attacker:8787",
			"localhost.evil.com:8787",
			"127.0.0.1:9999",
			"127.0.0.1",
			"127.0.0.1:",
			"127.0.0.1:08787",
			" 127.0.0.1:8787",
			"127.0.0.1:8787 ",
			"127.0.0.1:8787, evil.attacker:8787",
			["127.0.0.1:8787", "evil.attacker:8787"],
			"evil@127.0.0.1:8787",
			"127.0.0.1/api:8787",
			"::1:8787",
			"[::::]:8787",
		];
		for (const host of rejected) {
			expect(validateGatewayHost(host, allowed, 8787).ok).toBe(false);
		}
	});

	it("rejects Sec-Fetch-Site: cross-site on non-navigation API calls only", () => {
		expect(validateFetchSite({ "sec-fetch-site": "cross-site" }, false).ok).toBe(false);
		expect(validateFetchSite({ "sec-fetch-site": " Cross-Site " }, false).ok).toBe(false);
		expect(validateFetchSite({ "sec-fetch-site": "same-origin, cross-site" }, false).ok).toBe(false);
		expect(validateFetchSite({ "sec-fetch-site": "same-origin" }, false)).toEqual({ ok: true });
		expect(validateFetchSite({ "sec-fetch-site": "same-site" }, false)).toEqual({ ok: true });
		expect(validateFetchSite({ "sec-fetch-site": "none" }, false)).toEqual({ ok: true });
		expect(validateFetchSite({}, false)).toEqual({ ok: true });
		expect(validateFetchSite({ "sec-fetch-site": "cross-site" }, true)).toEqual({ ok: true });
		expect(validateFetchSite({ "sec-fetch-site": ["same-origin", "cross-site"] }, false).ok).toBe(false);
	});

	it("treats headersDistinct Host arrays strictly: exactly one value", () => {
		expect(validateGatewayHost(["127.0.0.1:8787"], allowed, 8787)).toEqual({ ok: true });
		expect(validateGatewayHost([], allowed, 8787).ok).toBe(false);
		expect(validateGatewayHost(["127.0.0.1:8787", "127.0.0.1:8787"], allowed, 8787).ok).toBe(false);
	});
});

function rawSocketStatus(port: number, headerLines: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		const sock = connect(port, "127.0.0.1", () => {
			sock.write(`GET /api/health HTTP/1.1\r\n${headerLines.join("\r\n")}\r\nConnection: close\r\n\r\n`);
		});
		let data = "";
		sock.on("data", (chunk: Buffer) => {
			data += chunk.toString("utf8");
		});
		sock.on("end", () => resolve(data.split("\r\n", 1)[0] ?? ""));
		sock.on("error", reject);
	});
}

describe("MobileGatewayServer duplicate header lines", () => {
	it("rejects duplicate Host lines and split Sec-Fetch-Site lines", async () => {
		const { port } = await startTestGateway();
		const ok = `Host: 127.0.0.1:${port}`;
		const evil = `Host: rebind.evil:${port}`;
		expect(await rawSocketStatus(port, [ok])).toContain(" 200 ");
		expect(await rawSocketStatus(port, [ok, evil])).toContain(" 403 ");
		expect(await rawSocketStatus(port, [evil, ok])).toContain(" 403 ");
		expect(await rawSocketStatus(port, [ok, ok])).toContain(" 403 ");
		const split = [ok, "Sec-Fetch-Site: same-origin", "Sec-Fetch-Site: cross-site"];
		expect(await rawSocketStatus(port, split)).toContain(" 403 ");
	});
});

describe("MobileGatewayServer DNS rebinding end-to-end", () => {
	it("returns 403 for forged Host + matching Origin on all API endpoints", async () => {
		const { port, cookie } = await startTestGateway();
		for (const forgedHost of ["evil.attacker:8787", `evil.attacker:${port}`]) {
			const origin = `http://${forgedHost}`;
			const requests: Array<{
				method: string;
				path: string;
				headers: Record<string, string>;
				body?: string;
			}> = [
				{ method: "GET", path: "/api/health", headers: { Host: forgedHost, Origin: origin } },
				{
					method: "POST",
					path: "/api/pair",
					headers: { Host: forgedHost, Origin: origin, "Content-Type": "application/json" },
					body: JSON.stringify({ code: "482913" }),
				},
				{
					method: "POST",
					path: "/api/rpc",
					headers: {
						Host: forgedHost,
						Origin: origin,
						Cookie: cookie,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ method: "sessions.list", args: [] }),
				},
				{
					method: "GET",
					path: "/api/events",
					headers: { Host: forgedHost, Origin: origin, Cookie: cookie },
				},
			];
			for (const req of requests) {
				expect((await rawRequest({ port, ...req })).status).toBe(403);
			}
		}
		expect((await rawRequest({ port, path: "/api/health", headers: { Host: "" } })).status).toBe(403);
		expect(
			(
				await rawRequest({
					port,
					path: "/api/health",
					headers: { Host: `127.0.0.1:${port}, evil.attacker:${port}` },
				})
			).status,
		).toBe(403);
	});
});

describe("MobileGatewayServer Sec-Fetch-Site & allowlist end-to-end", () => {
	it("returns 403 for Sec-Fetch-Site: cross-site on /api/* while allowing navigation /pair", async () => {
		const { port, cookie } = await startTestGateway();
		const validHost = `127.0.0.1:${port}`;
		const blockedApiRequests: Array<{
			method: string;
			path: string;
			headers: Record<string, string>;
			body?: string;
		}> = [
			{ method: "GET", path: "/api/health", headers: { Host: validHost, "Sec-Fetch-Site": "cross-site" } },
			{
				method: "POST",
				path: "/api/pair",
				headers: { Host: validHost, "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
				body: JSON.stringify({ code: "482913" }),
			},
			{
				method: "POST",
				path: "/api/rpc",
				headers: {
					Host: validHost,
					Cookie: cookie,
					"Content-Type": "application/json",
					"Sec-Fetch-Site": "cross-site",
				},
				body: JSON.stringify({ method: "sessions.list", args: [] }),
			},
			{
				method: "GET",
				path: "/api/events",
				headers: { Host: validHost, Cookie: cookie, "Sec-Fetch-Site": "cross-site" },
			},
			{
				method: "GET",
				path: "/api/mobile-asset/fake-token",
				headers: { Host: validHost, Cookie: cookie, "Sec-Fetch-Site": "cross-site" },
			},
		];
		for (const req of blockedApiRequests) {
			expect((await rawRequest({ port, ...req })).status).toBe(403);
		}
		const navPair = await rawRequest({
			port,
			path: "/pair?code=482913",
			headers: { Host: validHost, "Sec-Fetch-Site": "cross-site" },
		});
		expect(navPair.status).toBe(200);
	});

	it("allows valid 127.0.0.1, localhost, [::1], and local interface IP hosts", async () => {
		const { port } = await startTestGateway();
		const validHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
		const localIpv4 = Object.values(networkInterfaces())
			.flatMap((list) => list ?? [])
			.find((info) => info.family === "IPv4" && !info.internal && info.address)?.address;
		if (localIpv4) validHosts.push(`${localIpv4}:${port}`);

		for (const host of validHosts) {
			const res = await rawRequest({
				port,
				path: "/api/health",
				headers: { Host: host, "Sec-Fetch-Site": "same-origin" },
			});
			expect(res.status).toBe(200);
		}
	});
});
