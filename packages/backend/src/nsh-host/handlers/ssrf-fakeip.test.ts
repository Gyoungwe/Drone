import { expect, it } from "vitest";
import { browseConnectorCatalog, clearConnectorCatalogCache } from "./connectors-catalog";
import { assertSafeHttpsUrl, fetchSafeHttpsBuffer } from "./skills-fetch";

const okFetch: typeof fetch = async () => new Response('{"ok":true}', { status: 200 });

it("always blocks IP literal URLs including 198.18.0.0/15 and IPv4-mapped IPv6", () => {
	const blockedUrls = [
		"https://198.18.0.90/repos/owner/repo",
		"http://198.18.0.1/test",
		"https://198.19.255.254/api",
		"https://198.18.0.90./api",
		"https://0306.022.0.0132/api",
		"https://0xc6.0x12.0.0x5a/api",
		"https://0xc612005a/api",
		"https://3323068506/api",
		"https://[::ffff:198.18.0.90]/repos",
		"https://[0:0:0:0:0:ffff:c612:005a]/repos",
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

it("still blocks localhost, local-domain, and single-label hostnames even if DNS returns 198.18.0.90", async () => {
	for (const url of [
		"https://localhost/api",
		"https://LOCALHOST./api",
		"https://sub.localhost/api",
		"https://printer.local/api",
		"https://PRINTER.LOCAL./api",
		"https://service.internal/api",
		"https://intranet/api",
		"https://INTRANET./api",
	]) {
		await expect(
			fetchSafeHttpsBuffer(url, {
				fetchImpl: okFetch,
				lookupImpl: async () => ["198.18.0.90"],
			}),
		).rejects.toMatchObject({ code: "SSRF_BLOCKED" });
	}
});

it("rejects the entire request when DNS returns mixed Fake-IP and private/loopback/metadata records", async () => {
	const mixedRecords = [
		["198.18.0.90", "127.0.0.1"],
		["198.18.0.90", "169.254.169.254"],
		["::ffff:198.18.0.90", "::1"],
		["127.0.0.1", "198.18.0.90"],
	];
	for (const records of mixedRecords) {
		await expect(
			fetchSafeHttpsBuffer("https://api.github.com/repos/a/b", {
				fetchImpl: okFetch,
				lookupImpl: async () => records,
			}),
		).rejects.toMatchObject({ code: "SSRF_BLOCKED" });
	}
});

it("blocks non-IPv4-mapped IPv6 encodings of 198.18.0.0/15 (6to4 / NAT64 / IPv4-compatible)", async () => {
	for (const addr of ["64:ff9b::198.18.0.90", "2002:c612:005a::1", "::198.18.0.90"]) {
		await expect(
			fetchSafeHttpsBuffer("https://api.github.com/repos/a/b", {
				fetchImpl: okFetch,
				lookupImpl: async () => [addr],
			}),
		).rejects.toMatchObject({ code: "SSRF_BLOCKED" });
	}
});

it("blocks redirects to internal IPs, Fake-IP literals, and domains resolving to internal IPs", async () => {
	for (const location of [
		"https://127.0.0.1/secret",
		"https://10.0.0.1/secret",
		"https://169.254.169.254/latest/meta-data",
		"https://[::1]/secret",
		"https://198.18.0.90/secret",
	]) {
		const redirectFetch: typeof fetch = async () =>
			new Response(null, { status: 302, headers: { location } });
		await expect(
			fetchSafeHttpsBuffer("https://api.github.com/repos/a/b", {
				fetchImpl: redirectFetch,
				lookupImpl: async () => ["198.18.0.90"],
			}),
		).rejects.toMatchObject({ code: "SSRF_BLOCKED" });
	}

	const domainRedirectFetch: typeof fetch = async (input) => {
		if (String(input).includes("api.github.com")) {
			return new Response(null, {
				status: 302,
				headers: { location: "https://internal-hop.example.com/x" },
			});
		}
		return new Response("secret", { status: 200 });
	};
	await expect(
		fetchSafeHttpsBuffer("https://api.github.com/repos/a/b", {
			fetchImpl: domainRedirectFetch,
			lookupImpl: async (host) => (host === "api.github.com" ? ["198.18.0.90"] : ["127.0.0.1"]),
		}),
	).rejects.toMatchObject({ code: "SSRF_BLOCKED" });
});

it("allows Wave C2 biocontext-registry and official-mcp-registry under TUN Fake-IP", async () => {
	clearConnectorCatalogCache();
	const fakeCtx = {
		agentDir: "/nonexistent-agent-dir-for-fakeip-test",
		backend: {},
		defaultCwd: "/tmp",
		workspaceRoots: new Set(["/tmp"]),
		emitEvent: () => undefined,
	};
	const bioFetch: typeof fetch = async () =>
		new Response(
			JSON.stringify({
				servers: [
					{ id: "bio-one", name: "Bio One", description: "Test", url: "https://mcp.biocontext.ai/mcp/" },
				],
			}),
			{ status: 200 },
		);
	const bio = await browseConnectorCatalog(
		fakeCtx,
		{ source: "biocontext-registry", refresh: true },
		{ fetchImpl: bioFetch, lookupImpl: async () => ["198.18.2.128"] },
	);
	expect(bio.warning).toBeNull();
	expect(bio.items.some((i) => i.id === "bio-one")).toBe(true);

	const officialFetch: typeof fetch = async () =>
		new Response(
			JSON.stringify({
				servers: [
					{
						server: {
							name: "ebi-ols",
							title: "EMBL-EBI OLS",
							description: "Ontology lookup",
							repository: { url: "https://github.com/EBISPOT/ols4" },
							remotes: [{ url: "https://www.ebi.ac.uk/ols4/api/mcp" }],
						},
					},
				],
			}),
			{ status: 200 },
		);
	const official = await browseConnectorCatalog(
		fakeCtx,
		{ source: "official-mcp-registry", refresh: true },
		{ fetchImpl: officialFetch, lookupImpl: async () => ["198.18.2.120"] },
	);
	expect(official.warning).toBeNull();
	expect(official.items.some((i) => i.id === "ebi-ols")).toBe(true);
});
