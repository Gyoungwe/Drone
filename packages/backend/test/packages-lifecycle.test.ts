import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	type PackageManager,
	type PackageManagerProgressEvent,
	PackageService,
} from "../src/services/packages";
import { SessionRegistry } from "../src/session/registry";
import {
	closeWithLifecycleTrace,
	expectSessionPackage,
	sdkPackageFixture,
	writePiPackage,
} from "./package-lifecycle-fixture";

function harness(options: {
	manager: PackageManager;
	streaming?: boolean;
	isBuiltinPackage?: (name: string) => boolean;
}) {
	const registry = new SessionRegistry();
	const reload = vi.fn(async () => {});
	registry.add({
		session: { sessionId: "session-1", isStreaming: options.streaming === true, reload } as never,
		cwd: "/tmp/drone-package-lifecycle",
		unsubscribe: vi.fn(),
	});
	const service = new PackageService({
		registry,
		packageManagerFactory: () => options.manager,
		isBuiltinPackage: options.isBuiltinPackage,
	});
	return { service, reload };
}

function managerFixture(configured: Array<{ source: string; scope: "user" | "project" }> = []) {
	let progress: ((event: PackageManagerProgressEvent) => void) | undefined;
	return {
		configured,
		installed: [] as string[],
		installAndPersist: vi.fn(async (source: string) => {
			progress?.({ type: "start", action: "install", source, message: "staging" });
			progress?.({ type: "complete", action: "install", source, message: "verified" });
		}),
		update: vi.fn(async (source: string) => {
			progress?.({ type: "start", action: "update", source });
			progress?.({ type: "complete", action: "update", source });
		}),
		removeAndPersist: vi.fn(async (source: string) => {
			progress?.({ type: "start", action: "remove", source });
			progress?.({ type: "complete", action: "remove", source });
			return true;
		}),
		listConfiguredPackages: vi.fn(() => configured),
		setProgressCallback: vi.fn((callback: ((event: PackageManagerProgressEvent) => void) | undefined) => {
			progress = callback;
		}),
	} satisfies PackageManager & { configured: typeof configured; installed: string[] };
}

/** Let the fixture report the version an install wrote (`npm:<name>@<version>` → `<version>`). */
async function reportsInstalledVersion(manager: ReturnType<typeof managerFixture>) {
	const installed = join(await mkdtemp(join(tmpdir(), "drone-package-install-")), "node_modules", "pkg");
	await mkdir(installed, { recursive: true });
	const pinned = manager as typeof manager & { getInstalledPath?: () => string };
	pinned.getInstalledPath = () => installed;
	const install = manager.installAndPersist.getMockImplementation();
	manager.installAndPersist.mockImplementation(async (source: string) => {
		await install?.(source);
		await writeFile(join(installed, "package.json"), JSON.stringify({ version: source.split("@").at(-1) }));
	});
	return manager;
}

describe("PackageService lifecycle receipts", () => {
	it("records staging, verification and current-session reload for install", async () => {
		const manager = await reportsInstalledVersion(managerFixture());
		const { service, reload } = harness({ manager });

		const receipt = await service.installPackage("example-extension", "2.3.0");

		expect(receipt).toMatchObject({
			operation: "install",
			packageName: "example-extension",
			source: "npm:example-extension@2.3.0",
			version: "2.3.0",
			status: "succeeded",
			effect: "current-session",
		});
		expect(receipt.events.map((event) => event.type)).toEqual(["staged", "verified", "enabled", "reloaded"]);
		expect(reload).toHaveBeenCalledOnce();
		// Exactly the confirmed version, never whatever npm calls latest at install time.
		expect(manager.installAndPersist).toHaveBeenCalledWith("npm:example-extension@2.3.0");
	});

	it("refuses an install without an exact version", async () => {
		const manager = managerFixture();
		const { service } = harness({ manager });

		for (const version of ["latest", "^2.3.0", ""])
			expect((await service.installPackage("example-extension", version)).error?.code).toBe("invalid-source");
		expect(manager.installAndPersist).not.toHaveBeenCalled();
	});

	it("reports a streaming session as app-restart instead of claiming a reload", async () => {
		const manager = await reportsInstalledVersion(managerFixture());
		const { service, reload } = harness({ manager, streaming: true });

		const receipt = await service.installPackage("example-extension", "2.3.0");

		expect(receipt.effect).toBe("app-restart");
		expect(receipt.deferredSessionIds).toEqual(["session-1"]);
		expect(receipt.events.at(-1)?.type).toBe("reload_deferred");
		expect(reload).not.toHaveBeenCalled();
	});

	it("returns an npm-not-found error receipt without throwing", async () => {
		const manager = managerFixture();
		manager.installAndPersist.mockRejectedValue(new Error("spawn npm ENOENT"));
		const { service } = harness({ manager });

		const receipt = await service.installPackage("example-extension", "2.3.0");

		expect(receipt.status).toBe("failed");
		expect(receipt.error).toMatchObject({ code: "unavailable", retryable: true });
		expect(receipt.error?.message).toContain("DRONE_NPM_NOT_FOUND");
		expect(receipt.events.at(-1)?.type).toBe("failed");
	});

	it("protects built-in Drone packages from update and removal", async () => {
		const manager = managerFixture([{ source: "npm:@gyoungwe/pi-core", scope: "user" }]);
		const { service } = harness({ manager, isBuiltinPackage: (name) => name === "@gyoungwe/pi-core" });

		const update = await service.updatePackage("@gyoungwe/pi-core");
		const remove = await service.removePackage("npm:@gyoungwe/pi-core", "user");

		expect(update.error?.code).toBe("builtin");
		expect(remove.error?.code).toBe("builtin");
		expect(manager.update).not.toHaveBeenCalled();
		expect(manager.removeAndPersist).not.toHaveBeenCalled();
	});

	it("refuses a second, user-level copy of a bundled extension but lets an old copy be removed", async () => {
		const manager = managerFixture([{ source: "npm:@gyoungwe/pi-knowledge", scope: "user" }]);
		const { service } = harness({ manager });

		for (const receipt of [
			await service.installPackage("@gyoungwe/pi-knowledge", "1.0.0"),
			await service.updatePackage("@gyoungwe/pi-knowledge"),
			await service.rollbackPackage("@gyoungwe/pi-core", "0.3.0"),
		])
			expect(receipt.error?.code).toBe("builtin");
		expect(manager.installAndPersist).not.toHaveBeenCalled();
		expect(manager.update).not.toHaveBeenCalled();
		const remove = await service.removePackage("npm:@gyoungwe/pi-knowledge", "user");
		expect(remove.status).toBe("succeeded");
	});

	it("does not claim a package was disabled when removal returns no change", async () => {
		const manager = managerFixture([{ source: "npm:fixture-extension", scope: "user" }]);
		manager.removeAndPersist.mockResolvedValue(false);
		const { service, reload } = harness({ manager });

		const receipt = await service.removePackage("npm:fixture-extension", "user");

		expect(receipt).toMatchObject({
			operation: "remove",
			status: "failed",
			effect: "current-session",
			error: { code: "not-installed" },
		});
		expect(receipt.events.map((event) => event.type)).toEqual(["failed"]);
		expect(reload).not.toHaveBeenCalled();
	});

	it("keeps failed updates from reporting a new version or reload", async () => {
		const manager = managerFixture([{ source: "npm:fixture-extension@1.0.0", scope: "user" }]);
		manager.update.mockRejectedValue(new Error("registry unavailable"));
		const { service, reload } = harness({ manager });

		const receipt = await service.updatePackage("fixture-extension");

		expect(receipt).toMatchObject({
			operation: "update",
			status: "failed",
			error: { code: "unavailable", retryable: true },
		});
		expect(receipt.version).toBeUndefined();
		expect(reload).not.toHaveBeenCalled();
	});

	it("updates project-scoped packages and returns the selected scope", async () => {
		const manager = managerFixture([{ source: "npm:fixture-extension", scope: "project" }]);
		const { service } = harness({ manager });

		const receipt = await service.updatePackage("fixture-extension");

		expect(receipt.scope).toBe("project");
		expect(manager.update).toHaveBeenCalledWith("npm:fixture-extension");
	});

	it("reinstalls the unpinned source when an exact Pi version pin does not change", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-package-update-"));
		const installed = join(root, "node_modules", "fixture-extension");
		await mkdir(installed, { recursive: true });
		await writeFile(join(installed, "package.json"), JSON.stringify({ version: "1.0.0" }));
		const manager = managerFixture([{ source: "npm:fixture-extension@1.0.0", scope: "user" }]) as ReturnType<
			typeof managerFixture
		> & { getInstalledPath: ReturnType<typeof vi.fn> };
		manager.getInstalledPath = vi.fn(() => installed);
		manager.installAndPersist.mockImplementation(async () => {
			await writeFile(join(installed, "package.json"), JSON.stringify({ version: "1.1.0" }));
		});
		const { service } = harness({ manager });

		const receipt = await service.updatePackage("fixture-extension");

		expect(receipt.previousVersion).toBe("1.0.0");
		expect(receipt.version).toBe("1.1.0");
		expect(manager.installAndPersist).toHaveBeenCalledWith("npm:fixture-extension");
		await rm(root, { recursive: true, force: true });
	});

	it("rolls back an installed package to an explicit exact version", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-package-rollback-"));
		const installed = join(root, "node_modules", "fixture-extension");
		await mkdir(installed, { recursive: true });
		await writeFile(join(installed, "package.json"), JSON.stringify({ version: "1.1.0" }));
		const manager = managerFixture([{ source: "npm:fixture-extension", scope: "user" }]) as ReturnType<
			typeof managerFixture
		> & { getInstalledPath: ReturnType<typeof vi.fn> };
		manager.getInstalledPath = vi.fn(() => installed);
		manager.installAndPersist.mockImplementation(async (source: string) => {
			await writeFile(join(installed, "package.json"), JSON.stringify({ version: source.split("@").at(-1) }));
		});
		const { service } = harness({ manager });

		const receipt = await service.rollbackPackage("fixture-extension", "1.0.0");

		expect(receipt).toMatchObject({
			operation: "rollback",
			packageName: "fixture-extension",
			source: "npm:fixture-extension@1.0.0",
			previousVersion: "1.1.0",
			version: "1.0.0",
			status: "succeeded",
		});
		expect(receipt.events.map((event) => event.type)).toContain("rolled_back");
		expect(manager.installAndPersist).toHaveBeenCalledWith("npm:fixture-extension@1.0.0");
		await rm(root, { recursive: true, force: true });
	});
});

it("keeps v1 extension code in every session of the running app until restart (Pi package loading, T762)", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-sdk-package-lifecycle-")));
	const { backend, name, host, transition } = await sdkPackageFixture(root);
	try {
		const idle = await backend.createSession({});
		const streaming = await backend.createSession({});
		const streamSession = backend.requireSession(streaming.sessionId).session;
		const streamFlag = vi.spyOn(streamSession, "isStreaming", "get").mockReturnValue(true);
		const historicalFile = join(root, "previous.jsonl");
		await writeFile(
			historicalFile,
			JSON.stringify({
				type: "session",
				version: 3,
				id: "reopened-fixture",
				timestamp: new Date().toISOString(),
				cwd: idle.cwd,
			}),
		);
		const receipt = await backend.packages.updatePackage(name, host);
		expect(receipt).toMatchObject({ effect: "app-restart", version: "2.0.0" });
		expect(receipt.deferredSessionIds).toEqual([idle.sessionId, streaming.sessionId]);
		expect(transition).not.toHaveBeenCalled();
		const [fresh, reopened] = await Promise.all([
			backend.createSession({}),
			backend.openSession(historicalFile),
		]);
		for (const { sessionId } of [idle, streaming]) {
			const resources = await backend.getLoadedResources(sessionId);
			expectSessionPackage(resources, "1.0.0", "2.0.0");
			const skill = resources.skills.find(({ name }) => name === "fixture");
			if (!skill) throw new Error("The SDK did not load the fixture skill");
			// Pi semantics (T762): skill bodies are read live from the install, not frozen per session.
			expect(await readFile(skill.path, "utf8")).toContain("fixture_v2");
		}
		// Node caches ESM extension modules per path: new sessions read the v2 manifest and
		// skills but run v1 code until the app restarts, which is why the receipt says app-restart.
		for (const { sessionId } of [fresh, reopened])
			expectSessionPackage(await backend.getLoadedResources(sessionId), "2.0.0", undefined, "1.0.0");
		streamFlag.mockRestore();
		const { steps } = await closeWithLifecycleTrace(backend, idle.sessionId);
		expect(steps).toEqual(
			["staged", "verified", "enabled", "reload_deferred"].map((stage) => ({
				package: name,
				version: "2.0.0",
				stage,
			})),
		);
	} finally {
		await backend.dispose();
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	}
});

it("defers a user package update only in sessions that select its scope", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-sdk-package-scope-")));
	const { backend, name, host, cwd } = await sdkPackageFixture(root);
	try {
		await writePiPackage(join(cwd, ".pi", "npm", "node_modules", name), "3.0.0", "fixture_v3");
		await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: [`npm:${name}`] }));
		const filtered = join(root, "filter-project");
		await mkdir(join(filtered, ".pi"), { recursive: true });
		await writeFile(
			join(filtered, ".pi", "settings.json"),
			JSON.stringify({
				packages: [{ source: `npm:${name}`, autoload: false, extensions: ["+extension.mjs"] }],
			}),
		);
		const project = await backend.createSession({ cwd });
		const user = await backend.createSession({ cwd: filtered });
		const receipt = await backend.packages.updatePackage(name, host);
		expect(receipt).toMatchObject({
			status: "succeeded",
			scope: "user",
			deferredSessionIds: [user.sessionId],
		});
		const projectResources = await backend.getLoadedResources(project.sessionId);
		expect(projectResources.packageVersions).toEqual([
			{ packageName: name, scope: "project", currentVersion: "3.0.0" },
		]);
		expectSessionPackage(await backend.getLoadedResources(user.sessionId), "1.0.0", "2.0.0");
		const fresh = await backend.createSession({ cwd: filtered });
		expectSessionPackage(await backend.getLoadedResources(fresh.sessionId), "2.0.0", undefined, "1.0.0");
	} finally {
		await backend.dispose();
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	}
});
