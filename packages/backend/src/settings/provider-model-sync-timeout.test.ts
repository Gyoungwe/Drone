import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	LOCAL_SYNC_TIMEOUT_MS,
	type ProviderModelSyncDeps,
	SYNC_TIMEOUT_MS,
	syncUpstreamProviderModels,
} from "./provider-model-sync";

function makeHangingFetch() {
	return vi.fn((_url: string | URL | Request, init?: RequestInit) => {
		return new Promise<Response>((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => {
				reject(new DOMException("Aborted", "AbortError"));
			});
		});
	}) as unknown as typeof fetch;
}

function makeDeps(fetchImpl: typeof fetch): ProviderModelSyncDeps {
	const modelsDoc: Record<string, unknown> = { providers: {} };
	const authDoc: Record<string, unknown> = {};
	return {
		builtinIds: new Set(["openai", "ollama", "lmstudio"]),
		readAuth: async () => authDoc,
		readModels: async () => modelsDoc,
		updateModels: async (mutator) => mutator(modelsDoc),
		updateAuth: async (mutator) => mutator(authDoc),
		refreshLocalModels: async () => undefined,
		getModelCount: async () => 0,
		fetchImpl,
	};
}

describe("syncUpstreamProviderModels timeout policy", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("uses 30s timeout for ollama, lmstudio, and local/EasyTier endpoints", async () => {
		for (const input of [
			{ providerId: "ollama" },
			{ providerId: "lmstudio" },
			{ providerId: "youngwepc", baseUrl: "http://10.126.126.5:8080/v1" },
		]) {
			const deps = makeDeps(makeHangingFetch());
			let settledError: unknown;
			const promise = syncUpstreamProviderModels(deps, input).catch((err) => {
				settledError = err;
			});

			await vi.advanceTimersByTimeAsync(SYNC_TIMEOUT_MS);
			expect(settledError).toBeUndefined();

			await vi.advanceTimersByTimeAsync(LOCAL_SYNC_TIMEOUT_MS - SYNC_TIMEOUT_MS);
			await promise;
			expect(settledError).toBeInstanceOf(Error);
			expect((settledError as Error).message).toContain("30 秒");
		}
	});

	it("keeps 12s timeout for cloud endpoints and spoofed local-looking hostnames", async () => {
		for (const input of [
			{ providerId: "openai", baseUrl: "https://api.openai.com/v1" },
			{ providerId: "spoof", baseUrl: "https://127.0.0.1.evil.com/v1" },
		]) {
			const deps = makeDeps(makeHangingFetch());
			let settledError: unknown;
			const promise = syncUpstreamProviderModels(deps, input).catch((err) => {
				settledError = err;
			});

			await vi.advanceTimersByTimeAsync(SYNC_TIMEOUT_MS - 1);
			expect(settledError).toBeUndefined();

			await vi.advanceTimersByTimeAsync(1);
			await promise;
			expect(settledError).toBeInstanceOf(Error);
			expect((settledError as Error).message).toContain("12 秒");
		}
	});
});
