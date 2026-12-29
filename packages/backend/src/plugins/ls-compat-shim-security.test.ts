import { request as httpRequest } from "node:http";
import { afterEach, expect, it } from "vitest";
import { type LsCompatShimServer, startLsCompatShim } from "./ls-compat-shim";

const SERVICE = "/exa.language_server_pb.LanguageServerService";
const activeShims: LsCompatShimServer[] = [];

afterEach(async () => {
	while (activeShims.length > 0) {
		await activeShims.pop()?.close();
	}
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve: () => void = () => undefined;
	return {
		promise: new Promise<void>((r) => {
			resolve = r;
		}),
		resolve,
	};
}

function rawPost(
	port: number,
	path: string,
	body: string,
	headers: Record<string, string>,
): Promise<{ status: number; text: string }> {
	return new Promise((resolve, reject) => {
		const req = httpRequest({ hostname: "127.0.0.1", port, path, method: "POST", headers }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (c: Buffer) => chunks.push(c));
			res.on("end", () =>
				resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
			);
		});
		req.on("error", reject);
		if (body) req.write(body);
		req.end();
	});
}

function rawStreamStatus(
	port: number,
	headers: Record<string, string>,
	chunks: readonly string[],
	finish = true,
): Promise<number> {
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{ hostname: "127.0.0.1", port, path: `${SERVICE}/GetModelResponse`, method: "POST", headers },
			(res) => {
				res.resume();
				resolve(res.statusCode ?? 0);
			},
		);
		req.on("error", reject);
		for (const c of chunks) req.write(c);
		if (finish) req.end();
	});
}

it("rejects non-ASCII CSRF, DNS-rebinding Hosts, non-JSON Content-Type, and prototype pollution", async () => {
	const shim = await startLsCompatShim({ completePrompt: async (p) => `ok:${p}` });
	activeShims.push(shim);
	const host = `127.0.0.1:${shim.port}`;
	const tok = shim.csrfToken;
	const avail = `${SERVICE}/GetAvailableModels`;

	for (const bad of ["", "short", "é".repeat(32), "é".repeat(64), "a".repeat(128)]) {
		expect((await rawPost(shim.port, avail, "{}", { host, "x-codeium-csrf-token": bad })).status).toBe(403);
	}
	for (const badHost of [
		`localhost:${shim.port}`,
		`127.0.0.1:${shim.port + 1}`,
		`127.0.0.1.:${shim.port}`,
		`[::1]:${shim.port}`,
	]) {
		expect(
			(await rawPost(shim.port, avail, "{}", { host: badHost, "x-codeium-csrf-token": tok })).status,
		).toBe(403);
	}
	for (const ct of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) {
		expect(
			(await rawPost(shim.port, avail, "{}", { host, "content-type": ct, "x-codeium-csrf-token": tok }))
				.status,
		).toBe(415);
	}
	expect(
		(
			await rawPost(shim.port, avail, "{}", {
				host,
				"content-type": "application/connect+json; charset=utf-8",
				"x-codeium-csrf-token": tok,
			})
		).status,
	).toBe(200);

	const proto =
		'{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"prompt":"safe"}';
	const protoRes = await rawPost(shim.port, `${SERVICE}/GetModelResponse`, proto, {
		host,
		"content-type": "application/json",
		"x-codeium-csrf-token": tok,
	});
	expect(protoRes.status).toBe(200);
	expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
});

it("rejects chunked oversized streams and forged Content-Length with 413", async () => {
	const shim = await startLsCompatShim({ maxBodyBytes: 1024, completePrompt: async () => "ok" });
	activeShims.push(shim);
	const host = `127.0.0.1:${shim.port}`;
	const tok = shim.csrfToken;

	const chunked = await rawStreamStatus(
		shim.port,
		{
			host,
			"transfer-encoding": "chunked",
			"content-type": "application/json",
			"x-codeium-csrf-token": tok,
		},
		[`{"prompt":"${"a".repeat(600)}`, `${"b".repeat(800)}"}`],
	);
	expect(chunked).toBe(413);

	const forged = await rawStreamStatus(
		shim.port,
		{ host, "content-length": "99999999", "content-type": "application/json", "x-codeium-csrf-token": tok },
		["{}"],
		false,
	);
	expect(forged).toBe(413);
});

it("recovers from aborted streams, sync/async throws, hanging timeouts, and client disconnects without leaking slots", async () => {
	const disconnected = deferred();
	const disconnectEntered = deferred();
	let mode: "ok" | "syncThrow" | "asyncReject" | "hangIgnoreSignal" | "waitDisconnect" = "ok";
	const shim = await startLsCompatShim({
		maxConcurrent: 1,
		timeoutMs: 50,
		completePrompt: (prompt, { signal }) => {
			if (mode === "syncThrow") throw new Error("sync boom");
			if (mode === "asyncReject") return Promise.reject(new Error("async boom"));
			if (mode === "hangIgnoreSignal") return new Promise<string>(() => undefined);
			if (mode === "waitDisconnect") {
				disconnectEntered.resolve();
				return new Promise<string>((_res, rej) =>
					signal.addEventListener("abort", () => {
						disconnected.resolve();
						rej(new Error("client_gone"));
					}),
				);
			}
			return Promise.resolve(`ok:${prompt}`);
		},
	});
	activeShims.push(shim);
	const headers = { "content-type": "application/json", "x-codeium-csrf-token": shim.csrfToken };

	await new Promise<void>((resolve) => {
		const req = httpRequest({
			hostname: "127.0.0.1",
			port: shim.port,
			path: `${SERVICE}/GetModelResponse`,
			method: "POST",
			headers: { host: `127.0.0.1:${shim.port}`, "content-length": "500", ...headers },
		});
		req.on("error", () => resolve());
		req.write('{"prompt":"partial');
		setTimeout(() => req.destroy(), 15);
	});

	for (const nextMode of ["syncThrow", "asyncReject", "hangIgnoreSignal"] as const) {
		mode = nextMode;
		const r = await fetch(`${shim.address}${SERVICE}/GetModelResponse`, {
			method: "POST",
			headers,
			body: JSON.stringify({ prompt: nextMode }),
		});
		expect(r.status).toBe(nextMode === "hangIgnoreSignal" ? 504 : 502);
	}

	mode = "waitDisconnect";
	const abortClient = new AbortController();
	const pending = fetch(`${shim.address}${SERVICE}/GetModelResponse`, {
		method: "POST",
		headers,
		body: JSON.stringify({ prompt: "disconnect-me" }),
		signal: abortClient.signal,
	}).catch(() => undefined);
	await disconnectEntered.promise;
	abortClient.abort();
	await disconnected.promise;
	await pending;

	mode = "ok";
	const finalRes = await fetch(`${shim.address}${SERVICE}/GetModelResponse`, {
		method: "POST",
		headers,
		body: JSON.stringify({ prompt: "healthy" }),
	});
	expect(finalRes.status).toBe(200);
	expect(await finalRes.json()).toEqual({ response: "ok:healthy" });
});
