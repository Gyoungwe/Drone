import { expect, it } from "vitest";
import { installLanEndpointGuard, LanEndpointGuard, parseRemoteLanTarget } from "./lan-endpoint-guard";

it("parses non-loopback LAN/RFC1918/EasyTier/link-local/ULA targets and never blocks loopback or public URLs", () => {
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
	expect(parseRemoteLanTarget("http://169.254.10.20:8080/v1")).toEqual({
		key: "169.254.10.20:8080",
		host: "169.254.10.20",
		port: 8080,
	});
	expect(parseRemoteLanTarget("http://[::ffff:192.168.1.20]:11434/v1")).toEqual({
		key: "192.168.1.20:11434",
		host: "192.168.1.20",
		port: 11434,
	});
	expect(parseRemoteLanTarget("http://[fd12:3456::1]:8080/v1")).toEqual({
		key: "[fd12:3456::1]:8080",
		host: "fd12:3456::1",
		port: 8080,
	});
	expect(parseRemoteLanTarget("http://[fe80::1]:8080/v1")).toEqual({
		key: "[fe80::1]:8080",
		host: "fe80::1",
		port: 8080,
	});
	// Must NEVER block loopback or public endpoints
	expect(parseRemoteLanTarget("http://127.0.0.1:8080/v1")).toBeNull();
	expect(parseRemoteLanTarget("http://127.0.1.5:8080/v1")).toBeNull();
	expect(parseRemoteLanTarget("http://localhost:8080/v1")).toBeNull();
	expect(parseRemoteLanTarget("http://[::1]:8080/v1")).toBeNull();
	expect(parseRemoteLanTarget("http://[::ffff:127.0.0.1]:8080/v1")).toBeNull();
	expect(parseRemoteLanTarget("https://api.openai.com/v1")).toBeNull();
	expect(parseRemoteLanTarget("https://8.8.8.8/v1")).toBeNull();
	expect(parseRemoteLanTarget("https://[2001:4860:4860::8888]/v1")).toBeNull();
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

it("avoids unhandledRejection when caller aborts before shared probe rejects and bounds cache entries", async () => {
	let rejectProbe: ((err: Error) => void) | undefined;
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		const guard = new LanEndpointGuard({
			connectTimeoutMs: 1_500,
			cooldownMs: 30_000,
			probe: () =>
				new Promise<void>((_resolve, reject) => {
					rejectProbe = reject;
				}),
		});
		const ac = new AbortController();
		const pending = guard.assertReachable("http://10.126.126.9:8080/v1", { signal: ac.signal });
		ac.abort(new Error("caller stopped"));
		await expect(pending).rejects.toThrow(/aborted/u);
		rejectProbe?.(new Error("late probe timeout"));
		await new Promise((r) => setTimeout(r, 20));
		expect(unhandled).toEqual([]);

		// Reachable cache bounds memory across many distinct LAN targets without throwing
		const bounded = new LanEndpointGuard({ probe: async () => undefined });
		for (let i = 0; i < 300; i += 1) {
			await bounded.assertReachable(`http://10.0.${Math.floor(i / 200)}.${(i % 200) + 1}:8080/v1`);
		}
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

it("installLanEndpointGuard tolerates minimal stub runtimes without stream/streamSimple", () => {
	const stub = { dispose: () => undefined };
	expect(installLanEndpointGuard(stub as never)).toBe(stub);
	expect(installLanEndpointGuard(stub as never)).toBe(stub);
});
