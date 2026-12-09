import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { mockRegisterError } = vi.hoisted(() => ({
	mockRegisterError: { current: null as Error | null },
}));

vi.mock("./antigravity-acp", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./antigravity-acp")>();
	return {
		...actual,
		async registerAntigravityAcpProvider(
			runtime: Parameters<typeof actual.registerAntigravityAcpProvider>[0],
		) {
			if (mockRegisterError.current) throw mockRegisterError.current;
			return actual.registerAntigravityAcpProvider(runtime);
		},
	};
});

import { createPiJiti, resolveAntigravityPackageDir } from "./antigravity-local";
import { SessionEngine } from "./engine";
import { createEventBus, type ExtensionAPI } from "./sdk";

describe("packaged unpacked antigravity-acp jiti resolution & startup fault isolation", () => {
	afterEach(() => {
		mockRegisterError.current = null;
		vi.restoreAllMocks();
	});

	it("loads all 4 pi-antigravity-acp-provider entries from an isolated app.asar.unpacked tree without sibling node_modules", async () => {
		const isolatedRoot = await mkdtemp(join(tmpdir(), "drone-unpacked-acp-"));
		try {
			const unpackedPkgDir = join(
				isolatedRoot,
				"app.asar.unpacked",
				"node_modules",
				"pi-antigravity-acp-provider",
			);
			await mkdir(unpackedPkgDir, { recursive: true });
			await cp(resolveAntigravityPackageDir(), unpackedPkgDir, {
				recursive: true,
				filter: (src) => !src.includes(`${join("pi-antigravity-acp-provider", "node_modules")}`),
			});

			const jiti = createPiJiti({ fsCache: false });
			const [extMod, connMod, setupMod, launchMod] = await Promise.all([
				jiti.import(resolve(unpackedPkgDir, "extensions/index.ts")) as Promise<{
					registerAntigravityAcp?: (pi: ExtensionAPI) => void;
				}>,
				jiti.import(resolve(unpackedPkgDir, "src/acp/connection.ts")) as Promise<{
					AntigravityAcpConnection?: unknown;
				}>,
				jiti.import(resolve(unpackedPkgDir, "src/acp/setup.ts")) as Promise<{
					ensureAntigravityAcpReady?: unknown;
				}>,
				jiti.import(resolve(unpackedPkgDir, "src/acp/antigravity.ts")) as Promise<{
					resolveAntigravityAcpLaunch?: unknown;
				}>,
			]);

			expect(typeof extMod.registerAntigravityAcp).toBe("function");
			expect(typeof connMod.AntigravityAcpConnection).toBe("function");
			expect(typeof setupMod.ensureAntigravityAcpReady).toBe("function");
			expect(typeof launchMod.resolveAntigravityAcpLaunch).toBe("function");

			const registeredIds: string[] = [];
			const shim = {
				events: createEventBus(),
				registerProvider(first: unknown) {
					if (typeof first === "string") {
						registeredIds.push(first);
						return;
					}
					if (first && typeof first === "object" && "id" in first && typeof first.id === "string") {
						registeredIds.push(first.id);
					}
				},
				registerTool: vi.fn(),
				registerCommand: vi.fn(),
				on: vi.fn(),
			} as unknown as ExtensionAPI;

			extMod.registerAntigravityAcp?.(shim);
			expect(registeredIds).toContain("antigravity-acp");
		} finally {
			await rm(isolatedRoot, { recursive: true, force: true });
		}
	});

	it("logs error and still resolves a usable ModelRuntime when registerAntigravityAcpProvider throws", async () => {
		const boom = new Error("simulated antigravity-acp registration failure");
		mockRegisterError.current = boom;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

		const engine = new SessionEngine();
		const runtime = await engine.getModelRuntime();

		expect(runtime).toBeDefined();
		expect(typeof runtime.getRegisteredProviderIds).toBe("function");
		expect(errorSpy).toHaveBeenCalledWith(
			"[session-engine] failed to register antigravity-acp provider:",
			boom,
		);
	});
});
