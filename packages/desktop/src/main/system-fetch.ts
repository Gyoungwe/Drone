import { app, type ClientRequest, type IncomingMessage, net } from "electron";

function toHeaders(raw: Record<string, string | string[]> | undefined): Headers {
	const headers = new Headers();
	for (const [key, value] of Object.entries(raw ?? {})) {
		if (Array.isArray(value)) {
			for (const item of value) headers.append(key, item);
		} else if (typeof value === "string") {
			headers.set(key, value);
		}
	}
	return headers;
}

function abortReason(signal?: AbortSignal | null): unknown {
	return signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function toTargetUrl(input: Parameters<typeof fetch>[0]): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.toString();
	return input.url;
}

function buildResponse(
	req: ClientRequest,
	res: IncomingMessage,
	method: string,
	signal?: AbortSignal | null,
): Response {
	const headers = toHeaders(res.headers);
	const noBody =
		res.statusCode === 204 || res.statusCode === 205 || res.statusCode === 304 || method === "HEAD";
	if (noBody) return new Response(null, { status: res.statusCode, headers });
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			const onAbort = () => {
				req.abort();
				controller.error(abortReason(signal));
			};
			const clearAbort = () => signal?.removeEventListener("abort", onAbort);
			signal?.addEventListener("abort", onAbort, { once: true });
			res.on("data", (chunk) => controller.enqueue(new Uint8Array(chunk)));
			res.on("end", () => {
				clearAbort();
				controller.close();
			});
			res.on("error", (err) => {
				clearAbort();
				controller.error(err);
			});
		},
		cancel() {
			req.abort();
		},
	});
	return new Response(stream, { status: res.statusCode, headers });
}

/**
 * Electron `net.fetch(..., { redirect: "manual" })` cancels 3xx responses with
 * `Error: Redirect was cancelled` instead of returning the 3xx response and `Location` header.
 * Route manual-redirect requests through `net.request({ redirect: "manual" })` so SSRF hop
 * validation (e.g. `skill-updater`, `https-download`) preserves system proxy inheritance.
 */
function netRequestManualRedirect(url: string, init?: RequestInit): Promise<Response> {
	return new Promise<Response>((resolve, reject) => {
		const signal = init?.signal;
		if (signal?.aborted) {
			reject(abortReason(signal));
			return;
		}
		const method = init?.method ?? "GET";
		const req = net.request({ url, method, redirect: "manual" });
		for (const [key, value] of new Headers(init?.headers)) req.setHeader(key, value);

		let settled = false;
		const finish = (cb: () => void) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			cb();
		};
		const onAbort = () =>
			finish(() => {
				req.abort();
				reject(abortReason(signal));
			});
		signal?.addEventListener("abort", onAbort, { once: true });

		req.on("redirect", (statusCode, _method, redirectUrl, responseHeaders) =>
			finish(() => {
				const headers = toHeaders(responseHeaders);
				if (redirectUrl && !headers.has("location")) headers.set("location", redirectUrl);
				req.abort();
				resolve(new Response(null, { status: statusCode, headers }));
			}),
		);
		req.on("response", (res) => finish(() => resolve(buildResponse(req, res, method, signal))));
		req.on("error", (err) => finish(() => reject(err)));
		req.end();
	});
}

/**
 * Electron 主进程公网请求统一入口：在 Electron app 就绪后优先走 Chromium 网络栈
 * （`net.fetch` / `net.request`），自动继承 macOS / Windows 系统代理与系统 CA 信任库；
 * 单测或纯 Node 离线环境自动回退 `globalThis.fetch`。
 */
export const systemFetch: typeof fetch = (input, init) => {
	if (typeof app?.isReady === "function" && app.isReady()) {
		if (init?.redirect === "manual" && typeof net?.request === "function") {
			return netRequestManualRedirect(toTargetUrl(input), init);
		}
		if (typeof net?.fetch === "function") {
			const target = input instanceof URL ? input.toString() : input;
			return net.fetch(target, init);
		}
	}
	return globalThis.fetch(input, init);
};
