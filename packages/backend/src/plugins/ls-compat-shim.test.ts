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

function rawPost(
	port: number,
	path: string,
	body: string,
	headers: Record<string, string>,
	method = "POST",
): Promise<{ status: number; text: string }> {
	return new Promise((resolve, reject) => {
		const req = httpRequest({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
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

function authHeaders(token: string): Record<string, string> {
	return {
		"content-type": "application/json",
		"connect-protocol-version": "1",
		"x-codeium-csrf-token": token,
	};
}

it("serves GetAvailableModels, GetCascadeTrajectoryGeneratorMetadata, and GetModelResponse on 127.0.0.1:0", async () => {
	const secretKey = "sk-live-never-expose-me-99999";
	const calls: Array<{ prompt: string; model: string }> = [];
	const shim = await startLsCompatShim({
		completePrompt: async (prompt, { model }) => {
			calls.push({ prompt, model });
			return `verified:${prompt.slice(0, 12)}`;
		},
	});
	activeShims.push(shim);

	expect(shim.address).toBe(`http://127.0.0.1:${shim.port}`);
	expect(shim.csrfToken).toMatch(/^[0-9a-f]{64}$/u);
	const headers = authHeaders(shim.csrfToken);

	const avail = (await (
		await fetch(`${shim.address}${SERVICE}/GetAvailableModels`, { method: "POST", headers, body: "{}" })
	).json()) as {
		response: {
			models: Record<string, { model: string }>;
			tieredModelIds: { flashLite: string[]; flash: string[]; pro: string[] };
		};
	};
	expect(avail.response.models["drone-active"]?.model).toBe("DRONE_ACTIVE");
	expect(avail.response.models.DRONE_ACTIVE?.model).toBe("DRONE_ACTIVE");
	expect(avail.response.tieredModelIds).toEqual({
		flashLite: ["DRONE_ACTIVE"],
		flash: ["DRONE_ACTIVE"],
		pro: ["DRONE_ACTIVE"],
	});

	const meta = (await (
		await fetch(`${shim.address}${SERVICE}/GetCascadeTrajectoryGeneratorMetadata`, {
			method: "POST",
			headers,
			body: JSON.stringify({ cascadeId: "conv-123" }),
		})
	).json()) as { generatorMetadata: Array<{ model: string; chatModel?: { model: string } }> };
	expect(meta.generatorMetadata[0]?.model).toBe("DRONE_ACTIVE");
	expect(meta.generatorMetadata[0]?.chatModel?.model).toBe("MODEL_DRONE_ACTIVE");

	const modelBody = (await (
		await fetch(`${shim.address}${SERVICE}/GetModelResponse`, {
			method: "POST",
			headers,
			body: JSON.stringify({ prompt: "Check citation #1", model: "DRONE_ACTIVE" }),
		})
	).json()) as { response: string };
	expect(modelBody.response).toBe("verified:Check citati");
	expect(calls).toEqual([{ prompt: "Check citation #1", model: "DRONE_ACTIVE" }]);
	expect(JSON.stringify(modelBody)).not.toContain(secretKey);
});

it("rejects missing/wrong CSRF token, forged Host, non-POST, unknown path, invalid JSON, and oversized body", async () => {
	const shim = await startLsCompatShim({ completePrompt: async () => "ok", maxBodyBytes: 2048 });
	activeShims.push(shim);
	const validHost = `127.0.0.1:${shim.port}`;

	expect((await rawPost(shim.port, `${SERVICE}/GetAvailableModels`, "{}", { host: validHost })).status).toBe(
		403,
	);
	expect(
		(
			await rawPost(shim.port, `${SERVICE}/GetAvailableModels`, "{}", {
				host: validHost,
				"x-codeium-csrf-token": "0".repeat(64),
			})
		).status,
	).toBe(403);
	expect(
		(
			await rawPost(shim.port, `${SERVICE}/GetAvailableModels`, "{}", {
				host: `evil.example:${shim.port}`,
				"x-codeium-csrf-token": shim.csrfToken,
			})
		).status,
	).toBe(403);
	expect(
		(
			await rawPost(
				shim.port,
				`${SERVICE}/GetAvailableModels`,
				"",
				{ host: validHost, "x-codeium-csrf-token": shim.csrfToken },
				"GET",
			)
		).status,
	).toBe(405);
	expect(
		(
			await rawPost(shim.port, `${SERVICE}/DropAllTables`, "{}", {
				host: validHost,
				"x-codeium-csrf-token": shim.csrfToken,
			})
		).status,
	).toBe(404);
	expect(
		(
			await rawPost(shim.port, `${SERVICE}/GetModelResponse`, "{not-json", {
				host: validHost,
				"x-codeium-csrf-token": shim.csrfToken,
			})
		).status,
	).toBe(400);
	expect(
		(
			await rawPost(shim.port, `${SERVICE}/GetModelResponse`, JSON.stringify({ prompt: "x".repeat(4096) }), {
				host: validHost,
				"x-codeium-csrf-token": shim.csrfToken,
			})
		).status,
	).toBe(413);
});

it("enforces concurrency cap (429)", async () => {
	let markStarted!: () => void;
	const started = new Promise<void>((r) => {
		markStarted = r;
	});
	let releaseFirst!: () => void;
	const blocker = new Promise<void>((r) => {
		releaseFirst = r;
	});
	const shim = await startLsCompatShim({
		maxConcurrent: 1,
		timeoutMs: 2_000,
		completePrompt: async (_prompt, { signal }) => {
			markStarted();
			await new Promise<void>((resolve, reject) => {
				if (signal.aborted) return reject(signal.reason);
				signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				void blocker.then(resolve);
			});
			return "done";
		},
	});
	activeShims.push(shim);
	const headers = authHeaders(shim.csrfToken);
	const p1 = fetch(`${shim.address}${SERVICE}/GetModelResponse`, {
		method: "POST",
		headers,
		body: JSON.stringify({ prompt: "first" }),
	});
	await started;
	const r2 = await fetch(`${shim.address}${SERVICE}/GetModelResponse`, {
		method: "POST",
		headers,
		body: JSON.stringify({ prompt: "second" }),
	});
	expect(r2.status).toBe(429);
	releaseFirst();
	expect((await p1).status).toBe(200);
});

it("enforces per-request timeout (504) and aborts in-flight calls on idempotent close()", async () => {
	let timedOutAborted = false;
	const timeoutShim = await startLsCompatShim({
		timeoutMs: 40,
		completePrompt: async (_p, { signal }) =>
			new Promise<string>((_res, rej) => {
				signal.addEventListener("abort", () => {
					timedOutAborted = true;
					rej(new Error("aborted"));
				});
			}),
	});
	activeShims.push(timeoutShim);
	const tRes = await fetch(`${timeoutShim.address}${SERVICE}/GetModelResponse`, {
		method: "POST",
		headers: authHeaders(timeoutShim.csrfToken),
		body: JSON.stringify({ prompt: "slow" }),
	});
	expect(tRes.status).toBe(504);
	expect(timedOutAborted).toBe(true);

	let shutdownAborted = false;
	let markEntered!: () => void;
	const entered = new Promise<void>((r) => {
		markEntered = r;
	});
	const closingShim = await startLsCompatShim({
		timeoutMs: 5_000,
		completePrompt: async (_p, { signal }) => {
			markEntered();
			return new Promise<string>((_res, rej) => {
				signal.addEventListener("abort", () => {
					shutdownAborted = true;
					rej(new Error("closed"));
				});
			});
		},
	});
	const inflight = fetch(`${closingShim.address}${SERVICE}/GetModelResponse`, {
		method: "POST",
		headers: authHeaders(closingShim.csrfToken),
		body: JSON.stringify({ prompt: "will-abort" }),
	}).catch(() => undefined);
	await entered;
	await closingShim.close();
	await closingShim.close();
	await inflight;
	expect(closingShim.closed).toBe(true);
	expect(shutdownAborted).toBe(true);
});
