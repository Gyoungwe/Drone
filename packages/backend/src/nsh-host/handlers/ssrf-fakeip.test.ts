import { describe, expect, it } from "vitest";
import { assertSafeHttpsUrl, fetchSafeHttpsBuffer } from "./skills-fetch";

const okFetch: typeof fetch = async () => new Response('{"ok":true}', { status: 200 });

describe("SSRF Fake-IP guard (198.18.0.0/15)", () => {
	it("always blocks IP literal URLs including 198.18.0.0/15 and IPv4-mapped IPv6", () => {
		const blockedUrls = [
			"https://198.18.0.90/repos/owner/repo",
			"http://198.18.0.1/test",
			"https://198.19.255.254/api",
			"https://[::ffff:198.18.0.90]/repos",
			"https://127.0.0.1/admin",
			"https://169.254.169.254/latest/meta-data",
		];
		for (const url of blockedUrls) {
			expect(() => assertSafeHttpsUrl(url)).toThrow();
		}
	});

	it("still blocks public HTTPS domains resolving to private, loopback, link-local, CGNAT, or ULA IPs", async () => {
		const privateIps = [
			"127.0.0.1",
			"10.0.0.1",
			"172.16.0.1",
			"192.168.1.1",
			"169.254.169.254",
			"100.64.0.1",
			"0.0.0.0",
			"::1",
			"fc00::1",
			"fe80::1",
			"::ffff:127.0.0.1",
			"::ffff:169.254.169.254",
			"198.51.100.10",
		];
		for (const ip of privateIps) {
			await expect(
				fetchSafeHttpsBuffer("https://api.github.com/repos/a/b", {
					fetchImpl: okFetch,
					lookupImpl: async () => [ip],
				}),
			).rejects.toMatchObject({ code: "SSRF_BLOCKED" });
		}
	});

	it("allows public HTTPS domains resolving to Clash/Surge TUN Fake-IP 198.18.0.0/15", async () => {
		for (const fakeIp of ["198.18.0.90", "198.19.12.34", "::ffff:198.18.2.128"]) {
			const res = await fetchSafeHttpsBuffer("https://api.github.com/repos/a/b", {
				fetchImpl: okFetch,
				lookupImpl: async () => [fakeIp],
			});
			expect(res.buffer.toString("utf8")).toBe('{"ok":true}');
		}
	});

	it("still blocks localhost and local-domain hostnames even if DNS returns 198.18.0.90", async () => {
		for (const url of [
			"https://localhost/api",
			"https://sub.localhost/api",
			"https://printer.local/api",
			"https://service.internal/api",
		]) {
			await expect(
				fetchSafeHttpsBuffer(url, {
					fetchImpl: okFetch,
					lookupImpl: async () => ["198.18.0.90"],
				}),
			).rejects.toMatchObject({ code: "SSRF_BLOCKED" });
		}
	});
});
