import { expect, it, vi } from "vitest";
import { authorizeConnectorWithLoopback, startOAuthLoopbackServer } from "./oauth-loopback";

it("binds strictly to 127.0.0.1, rejects invalid requests, captures callback with zero secret echo, and releases port", async () => {
	const secretCode = "auth_code_secret_987654";
	const secretState = "state_nonce_secret_123456";
	const server = await startOAuthLoopbackServer({ expectedState: secretState, timeoutMs: 10_000 });
	try {
		const parsed = new URL(server.redirectUri);
		expect(parsed.protocol).toBe("http:");
		expect(parsed.hostname).toBe("127.0.0.1");
		expect(Number(parsed.port)).toBeGreaterThan(0);
		expect(parsed.pathname).toMatch(/^\/oauth\/callback\/[0-9a-f]{32}$/);

		// Wrong path -> 404
		const wrongPath = await fetch(
			`http://127.0.0.1:${server.port}/oauth/callback/wrong?code=abc&state=${secretState}`,
		);
		expect(wrongPath.status).toBe(404);
		expect(wrongPath.headers.get("content-security-policy")).toBe("default-src 'none'");
		expect(wrongPath.headers.get("x-content-type-options")).toBe("nosniff");

		// Non-GET -> 405
		const wrongMethod = await fetch(server.redirectUri, { method: "POST" });
		expect(wrongMethod.status).toBe(405);

		// Mismatched state -> 400 (does not abort valid flow, never echoes state)
		const badState = await fetch(`${server.redirectUri}?code=${secretCode}&state=forged_state`);
		expect(badState.status).toBe(400);
		const badStateText = await badState.text();
		expect(badStateText).not.toContain(secretCode);
		expect(badStateText).not.toContain("forged_state");

		// Duplicate state / code -> 400
		const dupState = await fetch(`${server.redirectUri}?code=${secretCode}&state=${secretState}&state=evil`);
		expect(dupState.status).toBe(400);
		const dupCode = await fetch(`${server.redirectUri}?code=${secretCode}&code=evil&state=${secretState}`);
		expect(dupCode.status).toBe(400);

		// Missing code -> 400
		const noCode = await fetch(`${server.redirectUri}?state=${secretState}`);
		expect(noCode.status).toBe(400);

		// Valid callback -> 200 and resolves waitForCallback
		const waitPromise = server.waitForCallback();
		const okRes = await fetch(
			`${server.redirectUri}?code=${secretCode}&state=${secretState}&token=secret_tok_xyz`,
		);
		expect(okRes.status).toBe(200);
		expect(okRes.headers.get("content-security-policy")).toBe("default-src 'none'");
		expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
		expect(okRes.headers.get("referrer-policy")).toBe("no-referrer");
		expect(okRes.headers.get("cache-control")).toBe("no-store");
		const okBody = await okRes.text();
		expect(okBody).toContain("授权已完成");
		expect(okBody).not.toContain(secretCode);
		expect(okBody).not.toContain(secretState);
		expect(okBody).not.toContain("secret_tok_xyz");

		const captured = await waitPromise;
		expect(captured).toContain(`code=${secretCode}`);
		expect(captured).toContain(`state=${secretState}`);

		// Port is released after callback completes
		await server.close();
		await expect(fetch(server.redirectUri)).rejects.toThrow();
	} finally {
		await server.close();
	}
});

it("auto-closes and releases the loopback port on timeout and on OAuth provider error", async () => {
	const timedOut = await startOAuthLoopbackServer({ timeoutMs: 80 });
	await expect(timedOut.waitForCallback()).rejects.toMatchObject({ code: "AUTH_TIMEOUT" });
	await expect(fetch(timedOut.redirectUri)).rejects.toThrow();

	const errored = await startOAuthLoopbackServer({ expectedState: "st-err", timeoutMs: 5_000 });
	const waitErr = errored.waitForCallback();
	const errRes = await fetch(
		`${errored.redirectUri}?error=access_denied&error_description=leaked_token_value&state=st-err`,
	);
	expect(errRes.status).toBe(400);
	const errBody = await errRes.text();
	expect(errBody).not.toContain("leaked_token_value");
	expect(errBody).not.toContain("st-err");
	await expect(waitErr).rejects.toMatchObject({ code: "AUTH_FAILED" });
	await errored.close();
});

it("captures loopback callback automatically in authorizeConnectorWithLoopback and falls back to manual prompt when unavailable", async () => {
	let capturedRedirect: string | undefined;
	const manualPrompt = vi.fn(async () => "https://manual.example/cb?code=manual");
	const openBrowser = vi.fn(async () => undefined);

	// 1. Automatic loopback capture (passes loopback redirectUri, no manual prompt invoked)
	let loopbackUri = "";
	let receivedRedirectUri: string | undefined;
	await authorizeConnectorWithLoopback({
		id: "benchling",
		startLoopback: async (opts) => {
			const handle = await startOAuthLoopbackServer(opts);
			loopbackUri = handle.redirectUri;
			return handle;
		},
		openBrowser,
		manualPrompt,
		authorize: async (_id, open, prompt, options) => {
			receivedRedirectUri = options?.redirectUri;
			await open("https://auth.example.org/authorize?state=st-auto-1");
			const ctrl = new AbortController();
			const promptPromise = prompt(ctrl.signal);
			const res = await fetch(`${loopbackUri}?code=auto_code_1&state=st-auto-1`);
			expect(res.status).toBe(200);
			capturedRedirect = await promptPromise;
		},
	});
	expect(receivedRedirectUri).toBe(loopbackUri);
	expect(capturedRedirect).toContain("code=auto_code_1");
	expect(openBrowser).toHaveBeenCalledTimes(1);
	expect(manualPrompt).not.toHaveBeenCalled();

	// 2. Fallback to manual prompt when loopback binding fails (passes manualOnly: true)
	let fallbackRedirect: string | undefined;
	let bindFailManualOnly: boolean | undefined;
	await authorizeConnectorWithLoopback({
		id: "benchling",
		startLoopback: async () => {
			throw new Error("EACCES");
		},
		openBrowser,
		manualPrompt,
		authorize: async (_id, open, prompt, options) => {
			bindFailManualOnly = options?.manualOnly;
			await open("https://auth.example.org/authorize?state=st-fallback");
			fallbackRedirect = await prompt(new AbortController().signal);
		},
	});
	expect(bindFailManualOnly).toBe(true);
	expect(fallbackRedirect).toBe("https://manual.example/cb?code=manual");
	expect(manualPrompt).toHaveBeenCalledTimes(1);

	// 3. Fallback to manual prompt in remote/headless mode (passes manualOnly: true)
	manualPrompt.mockClear();
	let remoteManualOnly: boolean | undefined;
	await authorizeConnectorWithLoopback({
		id: "benchling",
		remoteHeadless: true,
		openBrowser,
		manualPrompt,
		authorize: async (_id, _open, prompt, options) => {
			remoteManualOnly = options?.manualOnly;
			const res = await prompt(new AbortController().signal);
			expect(res).toBe("https://manual.example/cb?code=manual");
		},
	});
	expect(remoteManualOnly).toBe(true);
	expect(manualPrompt).toHaveBeenCalledTimes(1);
});

it("rejects DNS-rebinding Host header and protocol-relative request target on loopback server", async () => {
	const { request } = await import("node:http");
	const server = await startOAuthLoopbackServer({ expectedState: "st-host", timeoutMs: 10_000 });
	try {
		const rawReq = (path: string, host: string) =>
			new Promise<number>((resolve, reject) => {
				const req = request(
					{ host: "127.0.0.1", port: server.port, path, headers: { Host: host } },
					(res) => {
						res.resume();
						res.once("end", () => resolve(res.statusCode ?? 0));
					},
				);
				req.once("error", reject);
				req.end();
			});
		expect(await rawReq(`${server.path}?code=abc&state=st-host`, "evil.example:9999")).toBe(400);
		expect(
			await rawReq(`//evil.example${server.path}?code=abc&state=st-host`, `127.0.0.1:${server.port}`),
		).toBe(400);
	} finally {
		await server.close();
	}
});
