import { createServer, type RequestListener, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
	parseLoopbackRedirectTarget,
	sanitizeAuthError,
	sendPinnedLoopbackCallback,
	validateLoopbackCallbackUrl,
} from "./oauth-callback-relay";

const servers: Server[] = [];

afterEach(async () => {
	while (servers.length > 0) {
		const srv = servers.pop();
		if (srv) {
			srv.closeAllConnections?.();
			await new Promise<void>((resolve) => srv.close(() => resolve()));
		}
	}
});

async function startLocalServer(handler: RequestListener): Promise<{ port: number; server: Server }> {
	const server = createServer(handler);
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
	return { port: addr.port, server };
}

const TARGET = { host: "localhost" as const, port: 45678, pathname: "/auth/callback" };

it("rejects state omission downgrade bypass and query parameter pollution", () => {
	expect(
		validateLoopbackCallbackUrl(
			"http://localhost:45678/auth/callback?code=valid-code&state=expected-state",
			TARGET,
			"expected-state",
		),
	).toEqual({ search: "?code=valid-code&state=expected-state" });
	expect(
		validateLoopbackCallbackUrl(
			"http://127.0.0.1:45678/auth/callback?error=access_denied&state=expected-state",
			TARGET,
			"expected-state",
		),
	).toEqual({ search: "?error=access_denied&state=expected-state" });

	for (const bypass of [
		"http://localhost:45678/auth/callback?code=attacker-code",
		"http://localhost:45678/auth/callback?error=access_denied",
		"http://localhost:45678/auth/callback?code=attacker-code&state=",
		"http://localhost:45678/auth/callback?code=good&code=evil&state=expected-state",
		"http://localhost:45678/auth/callback?error=a&error=b&state=expected-state",
		"http://localhost:45678/auth/callback?code=good&state=expected-state&state=evil",
		"http://localhost:45678/auth/callback?code=good&error=access_denied&state=expected-state",
		"http://localhost:45678/auth/callback?code=&state=expected-state",
		"http://localhost:45678/auth/callback?error=&state=expected-state",
	]) {
		expect(() => validateLoopbackCallbackUrl(bypass, TARGET, "expected-state")).toThrow();
	}

	expect(() =>
		validateLoopbackCallbackUrl("http://localhost:45678/auth/callback?code=1&state=a&state=b", TARGET),
	).toThrow();
});

it("rejects obfuscated IPs, userinfo, port/path mismatches, and encoded traversal", () => {
	for (const bad of [
		"http://localhost@evil.com:45678/auth/callback?code=1&state=s",
		"http://localhost:45678@evil.com/auth/callback?code=1&state=s",
		"http://0.0.0.0:45678/auth/callback?code=1&state=s",
		"http://2130706433:45678/auth/callback?code=1&state=s",
		"http://0x7f000001:45678/auth/callback?code=1&state=s",
		"http://0177.0.0.1:45678/auth/callback?code=1&state=s",
		"http://[::1]:45678/auth/callback?code=1&state=s",
		"http://localhost.evil.com:45678/auth/callback?code=1&state=s",
		"http://localhost:045678/auth/callback?code=1&state=s",
		"http://localhost/auth/callback?code=1&state=s",
		"http://localhost:45678/auth/./callback?code=1&state=s",
		"http://localhost:45678/auth/%2e%2e/auth/callback?code=1&state=s",
		"http://localhost:45678/auth/callback%2f?code=1&state=s",
		"http://localhost:45678/auth/callback%5c?code=1&state=s",
		"http://localhost:45678/auth/callback\u2028?code=1&state=s",
	]) {
		expect(() => validateLoopbackCallbackUrl(bad, TARGET, "s")).toThrow();
	}
});

it("rejects query-smuggled, hashed, or traversal redirect_uri targets", () => {
	expect(
		parseLoopbackRedirectTarget(
			"https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A54303%2Fauth%2Fcallback",
		),
	).toEqual({ host: "localhost", port: 54303, pathname: "/auth/callback" });
	for (const badRedirect of [
		"http://localhost:54303/auth/callback?extra=1",
		"http://localhost:54303/auth/callback#frag",
		"http://localhost:54303/auth/%2e%2e/callback",
		"http://localhost.evil.com:54303/auth/callback",
		"http://[::1]:54303/auth/callback",
	]) {
		expect(
			parseLoopbackRedirectTarget(
				`https://accounts.google.com/o/oauth2/auth?redirect_uri=${encodeURIComponent(badRedirect)}`,
			),
		).toBeUndefined();
	}
});

describe("sendPinnedLoopbackCallback transport hardening", () => {
	it("caps oversized response bodies without hanging", async () => {
		const srv = await startLocalServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "text/plain" });
			res.write(Buffer.alloc(2048, "A"));
			res.write(Buffer.alloc(2048, "B"));
			// Intentionally never end to verify cap closes stream cleanly
		});
		await expect(
			sendPinnedLoopbackCallback({ host: "localhost", port: srv.port, pathname: "/cb" }, "?code=ok", {
				maxResponseBytes: 1024,
				timeoutMs: 2_000,
			}),
		).resolves.toBeUndefined();
	});

	it("enforces wall-clock timeout against slowloris trickle responses", async () => {
		let trickle: ReturnType<typeof setInterval> | undefined;
		const srv = await startLocalServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "text/plain" });
			trickle = setInterval(() => {
				if (!res.destroyed) res.write("x");
			}, 25);
			res.once("close", () => clearInterval(trickle));
		});
		try {
			await expect(
				sendPinnedLoopbackCallback({ host: "localhost", port: srv.port, pathname: "/cb" }, "?code=ok", {
					timeoutMs: 120,
					maxResponseBytes: 64 * 1024,
				}),
			).rejects.toMatchObject({ code: "AUTH_FAILED" });
		} finally {
			clearInterval(trickle);
		}
	});

	it("aborts in-flight loopback relay immediately when AbortSignal fires", async () => {
		const srv = await startLocalServer((_req, _res) => {
			// Hold connection open
		});
		const ac = new AbortController();
		const pending = sendPinnedLoopbackCallback(
			{ host: "localhost", port: srv.port, pathname: "/cb" },
			"?code=ok",
			{ signal: ac.signal, timeoutMs: 5_000 },
		);
		setTimeout(() => ac.abort(), 30);
		await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
	});
});

describe("sanitizeAuthError", () => {
	it("redacts OAuth codes, URL queries, tokens, and secrets while keeping safe messages", () => {
		expect(sanitizeAuthError("Login cancelled", "fallback")).toBe("Login cancelled");
		const scrubbed = sanitizeAuthError(
			"OAuth failed: code=4/0A_SECRET_CODE state=st_secret access_token=ya29.SECRET_TOK client_secret=topsecret http://localhost:43210/cb?code=4/0A_URL_CODE&state=st2",
			"fallback",
		);
		expect(scrubbed).not.toContain("4/0A_SECRET_CODE");
		expect(scrubbed).not.toContain("st_secret");
		expect(scrubbed).not.toContain("SECRET_TOK");
		expect(scrubbed).not.toContain("topsecret");
		expect(scrubbed).not.toContain("4/0A_URL_CODE");
		expect(scrubbed).not.toContain("st2");
	});
});
