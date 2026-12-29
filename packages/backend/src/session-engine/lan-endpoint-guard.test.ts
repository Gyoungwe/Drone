import { expect, it } from "vitest";
import { LanEndpointGuard, parseRemoteLanTarget } from "./lan-endpoint-guard";

it("parses non-loopback LAN/RFC1918/EasyTier targets and excludes loopback and public URLs", () => {
	expect(parseRemoteLanTarget("http://10.126.126.5:8080/v1")).toEqual({
		key: "10.126.126.5:8080",
		host: "10.126.126.5",
		port: 8080,
	});
	expect(parseRemoteLanTarget("http://192.168.1.20:11434/v1")).toEqual({
		key: "192.168.1.20:11434",
		host: "192.168.1.20",
		port: 11434,
	});
	expect(parseRemoteLanTarget("http://127.0.0.1:8080/v1")).toBeNull();
	expect(parseRemoteLanTarget("http://localhost:8080/v1")).toBeNull();
	expect(parseRemoteLanTarget("https://api.openai.com/v1")).toBeNull();
});

it("coalesces 4 concurrent probes to offline LAN host (10.126.126.5:8080) and opens 30s cooldown", async () => {
	let probeCalls = 0;
	let fakeNow = 1_000;
	const guard = new LanEndpointGuard({
		connectTimeoutMs: 1_500,
		cooldownMs: 30_000,
		now: () => fakeNow,
		probe: async (host, port) => {
			probeCalls += 1;
			await new Promise((r) => setTimeout(r, 25));
			throw new Error(`LAN endpoint ${host}:${port} connect timed out`);
		},
	});
	const results = await Promise.allSettled([
		guard.assertReachable("http://10.126.126.5:8080/v1"),
		guard.assertReachable("http://10.126.126.5:8080/v1"),
		guard.assertReachable("http://10.126.126.5:8080/v1"),
		guard.assertReachable("http://10.126.126.5:8080/v1"),
	]);
	expect(probeCalls).toBe(1);
	for (const r of results) expect(r.status).toBe("rejected");

	fakeNow += 5_000;
	const t0 = performance.now();
	await expect(guard.assertReachable("http://10.126.126.5:8080/v1")).rejects.toThrow(/cooldown/u);
	expect(performance.now() - t0).toBeLessThan(20);
	expect(probeCalls).toBe(1);

	fakeNow += 30_000;
	await expect(guard.assertReachable("http://10.126.126.5:8080/v1")).rejects.toThrow(/timed out/u);
	expect(probeCalls).toBe(2);
});
