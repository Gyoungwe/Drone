import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchSafeHttpsBuffer } from "./skills-fetch";

const PUBLIC_DNS = async () => ["140.82.121.6"];

describe("fetchSafeHttpsBuffer GitHub read-only token forwarding", () => {
	const origGithub = process.env.GITHUB_TOKEN;
	const origGh = process.env.GH_TOKEN;

	afterEach(() => {
		if (origGithub === undefined) delete process.env.GITHUB_TOKEN;
		else process.env.GITHUB_TOKEN = origGithub;
		if (origGh === undefined) delete process.env.GH_TOKEN;
		else process.env.GH_TOKEN = origGh;
	});

	it("attaches Bearer token for https://api.github.com (port 443) and prefers GITHUB_TOKEN over GH_TOKEN", async () => {
		process.env.GITHUB_TOKEN = "  ghp_testTokenPrimary1234567890  ";
		process.env.GH_TOKEN = "ghp_testTokenFallback1234567890";
		const seenHeaders: Array<Record<string, string>> = [];
		const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
			return new Response("ok", { status: 200 });
		}) as unknown as typeof fetch;

		await fetchSafeHttpsBuffer("https://api.github.com:443/repos/org/repo/git/trees/HEAD", {
			fetchImpl,
			lookupImpl: PUBLIC_DNS,
		});
		expect(seenHeaders[0]?.Authorization).toBe("Bearer ghp_testTokenPrimary1234567890");

		delete process.env.GITHUB_TOKEN;
		await fetchSafeHttpsBuffer("https://api.github.com/repos/org/repo/commits/HEAD", {
			fetchImpl,
			lookupImpl: PUBLIC_DNS,
		});
		expect(seenHeaders[1]?.Authorization).toBe("Bearer ghp_testTokenFallback1234567890");
	});

	it("never sends Authorization to raw.githubusercontent.com, third-party hosts, or redirect targets", async () => {
		process.env.GITHUB_TOKEN = "ghp_secretDoNotLeak9999999999";
		delete process.env.GH_TOKEN;
		const calls: Array<{ url: string; auth?: string }> = [];
		const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			const href = String(url);
			const headers = (init?.headers ?? {}) as Record<string, string>;
			calls.push({ url: href, auth: headers.Authorization });
			if (href.startsWith("https://api.github.com/")) {
				return new Response(null, {
					status: 302,
					headers: { location: "https://raw.githubusercontent.com/org/repo/HEAD/SKILL.md" },
				});
			}
			return new Response("# skill", { status: 200 });
		}) as unknown as typeof fetch;

		await fetchSafeHttpsBuffer("https://api.github.com/repos/org/repo/contents/SKILL.md", {
			fetchImpl,
			lookupImpl: PUBLIC_DNS,
		});
		expect(calls).toHaveLength(2);
		expect(calls[0]?.auth).toBe("Bearer ghp_secretDoNotLeak9999999999");
		expect(calls[1]?.url).toBe("https://raw.githubusercontent.com/org/repo/HEAD/SKILL.md");
		expect(calls[1]?.auth).toBeUndefined();

		calls.length = 0;
		await fetchSafeHttpsBuffer("https://example.com/SKILL.md", {
			fetchImpl,
			lookupImpl: PUBLIC_DNS,
		});
		expect(calls[0]?.auth).toBeUndefined();
	});

	it("redacts token from thrown network errors", async () => {
		const secret = "ghp_superSecretTokenForRedactionTest";
		process.env.GITHUB_TOKEN = secret;
		const fetchImpl = vi.fn(async () => {
			throw new Error(`request failed with Bearer ${secret}`);
		}) as unknown as typeof fetch;

		await expect(
			fetchSafeHttpsBuffer("https://api.github.com/repos/org/repo/commits/HEAD", {
				fetchImpl,
				lookupImpl: PUBLIC_DNS,
			}),
		).rejects.toThrow(/^(?!.*ghp_superSecretTokenForRedactionTest).*$/);
	});
});

describe("fetchSafeHttpsBuffer GitHub token red-team boundaries", () => {
	const origGithub = process.env.GITHUB_TOKEN;
	const origGh = process.env.GH_TOKEN;

	afterEach(() => {
		if (origGithub === undefined) delete process.env.GITHUB_TOKEN;
		else process.env.GITHUB_TOKEN = origGithub;
		if (origGh === undefined) delete process.env.GH_TOKEN;
		else process.env.GH_TOKEN = origGh;
	});

	it("blocks CRLF header injection tokens, lookalike hosts, non-443 ports, http, and 301/307/308 redirects", async () => {
		const calls: Array<{ url: string; auth?: string }> = [];
		const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			const href = String(url);
			const headers = (init?.headers ?? {}) as Record<string, string>;
			calls.push({ url: href, auth: headers.Authorization });
			if (href.includes("/redirect-307")) {
				return new Response(null, {
					status: 307,
					headers: { location: "https://api.github.com/repos/org/repo/after-redirect" },
				});
			}
			return new Response("ok", { status: 200 });
		}) as unknown as typeof fetch;

		// CRLF injection in GITHUB_TOKEN must be rejected (no Authorization header sent)
		process.env.GITHUB_TOKEN = "ghp_validPrefix\r\nX-Injected: evil";
		delete process.env.GH_TOKEN;
		await fetchSafeHttpsBuffer("https://api.github.com/repos/org/repo/commits/HEAD", {
			fetchImpl,
			lookupImpl: PUBLIC_DNS,
		});
		expect(calls.at(-1)?.auth).toBeUndefined();

		// Valid token must NEVER go to lookalike host, non-443 port, http, or hop >= 1 redirects
		process.env.GITHUB_TOKEN = "ghp_cleanToken1234567890";
		await expect(
			fetchSafeHttpsBuffer("http://api.github.com/repos/org/repo/commits/HEAD", {
				fetchImpl,
				lookupImpl: PUBLIC_DNS,
			}),
		).rejects.toThrow(/Blocked unsafe remote URL/i);

		for (const url of [
			"https://api.github.com.evil.com/repos/org/repo/commits/HEAD",
			"https://api.github.com:8443/repos/org/repo/commits/HEAD",
			"https://api.github.com./repos/org/repo/commits/HEAD",
		]) {
			calls.length = 0;
			await fetchSafeHttpsBuffer(url, { fetchImpl, lookupImpl: PUBLIC_DNS });
			expect(calls[0]?.auth).toBeUndefined();
		}

		calls.length = 0;
		await fetchSafeHttpsBuffer("https://api.github.com/repos/org/repo/redirect-307", {
			fetchImpl,
			lookupImpl: PUBLIC_DNS,
		});
		expect(calls).toHaveLength(2);
		expect(calls[0]?.auth).toBe("Bearer ghp_cleanToken1234567890");
		expect(calls[1]?.auth).toBeUndefined();
	});
});
