import { cp, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initLogging } from "../log";

const { mockRegisterError, failCjsForAntigravity } = vi.hoisted(() => ({
	mockRegisterError: { current: null as Error | null },
	failCjsForAntigravity: { current: false },
}));

vi.mock("node:module", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:module")>();
	return {
		...actual,
		createRequire(filename: string | URL) {
			const req = actual.createRequire(filename);
			if (!failCjsForAntigravity.current) return req;
			const wrappedResolve = Object.assign(
				(id: string, options?: { paths?: string[] }) => {
					if (id === "pi-antigravity-acp-provider/package.json") {
						const err = new Error(`Cannot find module '${id}'`) as NodeJS.ErrnoException;
						err.code = "MODULE_NOT_FOUND";
						throw err;
					}
					return req.resolve(id, options);
				},
				{ paths: req.resolve.paths.bind(req.resolve) },
			);
			return Object.assign((id: string) => req(id), req, { resolve: wrappedResolve });
		},
	};
});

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

afterEach(() => {
	mockRegisterError.current = null;
	failCjsForAntigravity.current = false;
	vi.restoreAllMocks();
});

describe("packaged unpacked antigravity-acp jiti resolution", () => {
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

	it("falls back to import.meta.resolve when createRequire cannot see shell node_modules (hot-update slot)", async () => {
		failCjsForAntigravity.current = true;
		const pkgDir = resolveAntigravityPackageDir();
		expect(pkgDir).toMatch(/pi-antigravity-acp-provider$/);

		const jiti = createPiJiti({ fsCache: false });
		const extMod = (await jiti.import(resolve(pkgDir, "extensions/index.ts"))) as {
			registerAntigravityAcp?: unknown;
		};
		expect(typeof extMod.registerAntigravityAcp).toBe("function");
	});
});

describe("hot-update slot antigravity-acp resolution", () => {
	it("preserves physical hot-update slot node_modules directory when resolved from a slot", async () => {
		const slotRoot = await mkdtemp(join(tmpdir(), "drone-slot-acp-"));
		try {
			const slotPkgDir = join(
				slotRoot,
				"slots",
				"0.39.4-abcd1234",
				"node_modules",
				"pi-antigravity-acp-provider",
			);
			await mkdir(slotPkgDir, { recursive: true });
			await cp(resolveAntigravityPackageDir(), slotPkgDir, {
				recursive: true,
				filter: (src) => !src.includes(`${join("pi-antigravity-acp-provider", "node_modules")}`),
			});
			const pkgJsonPath = join(slotPkgDir, "package.json");
			const resolvedDir = resolveAntigravityPackageDir(() => pkgJsonPath);
			expect(resolvedDir).toBe(slotPkgDir);
			const pkg = JSON.parse(await readFile(pkgJsonPath, "utf8")) as { version?: string };
			expect(pkg.version).toBe("0.1.26");
		} finally {
			await rm(slotRoot, { recursive: true, force: true });
		}
	});
});

describe("antigravity-acp startup fault isolation", () => {
	it("logs error to both main log and console and still resolves a usable ModelRuntime when registerAntigravityAcpProvider throws", async () => {
		const boom = new Error("simulated antigravity-acp registration failure");
		mockRegisterError.current = boom;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const logDir = await mkdtemp(join(tmpdir(), "drone-acp-log-"));
		try {
			initLogging(logDir);
			const engine = new SessionEngine();
			const runtime = await engine.getModelRuntime();

			expect(runtime).toBeDefined();
			expect(typeof runtime.getRegisteredProviderIds).toBe("function");
			expect(errorSpy).toHaveBeenCalledWith(
				"[session-engine] failed to register antigravity-acp provider:",
				boom,
			);
			const logFiles = (await readdir(logDir)).filter((name) => /^main-.*\.log$/u.test(name));
			const firstLog = logFiles[0];
			expect(firstLog).toBeDefined();
			const logContent = await readFile(join(logDir, firstLog ?? ""), "utf8");
			expect(logContent).toContain("[session-engine] failed to register antigravity-acp provider:");
		} finally {
			await rm(logDir, { recursive: true, force: true });
		}
	});
});
