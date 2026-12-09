import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfiguredPackageInfo } from "@drone/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PackageManager } from "../services/packages";
import {
	buildNpmLatestUrl,
	checkThirdPartyNpmUpdates,
	parseThirdPartyNpmPackageName,
	updateThirdPartyNpmPackage,
} from "./third-party-npm-updates";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function createFakeManager(initial: ConfiguredPackageInfo[], installedDirs: Record<string, string>) {
	let configured = [...initial];
	const update = vi.fn(async (source?: string) => {
		if (source && installedDirs[source]) {
			writeFileSync(join(installedDirs[source], "package.json"), JSON.stringify({ version: "2.0.0" }));
		}
	});
	const installAndPersist = vi.fn(async (source: string, opts?: { local?: boolean }) => {
		const scope = opts?.local ? "project" : "user";
		if (!configured.some((p) => p.source === source && p.scope === scope)) {
			configured.push({ source, scope });
		}
		if (installedDirs[source]) {
			writeFileSync(join(installedDirs[source], "package.json"), JSON.stringify({ version: "2.1.0" }));
		}
	});
	const removeAndPersist = vi.fn(async (source: string, opts?: { local?: boolean }) => {
		const scope = opts?.local ? "project" : "user";
		const before = configured.length;
		configured = configured.filter((p) => !(p.source === source && p.scope === scope));
		return configured.length < before;
	});
	const manager: PackageManager = {
		listConfiguredPackages: () => configured,
		installAndPersist,
		update,
		removeAndPersist,
		getInstalledPath: (source) => installedDirs[source],
		refresh: vi.fn(async () => undefined),
	};
	return { manager, update, installAndPersist, removeAndPersist };
}

describe("third-party npm updates", () => {
	it("rejects first-party @gyoungwe/*, local paths, git URLs, and malformed package names", () => {
		expect(parseThirdPartyNpmPackageName("npm:@gyoungwe/drone-harness")).toBeNull();
		expect(parseThirdPartyNpmPackageName("npm:@gyoungwe/pi-zotero")).toBeNull();
		expect(parseThirdPartyNpmPackageName("/local/ext")).toBeNull();
		expect(parseThirdPartyNpmPackageName("https://github.com/user/repo.git")).toBeNull();
		expect(parseThirdPartyNpmPackageName("npm:../escape")).toBeNull();
		expect(parseThirdPartyNpmPackageName("npm:foo%2fbar")).toBeNull();
		expect(parseThirdPartyNpmPackageName("npm:foo@file:///etc/passwd")).toBeNull();
		expect(parseThirdPartyNpmPackageName("npm:foo@http://evil.example/pkg.tgz")).toBeNull();
		expect(parseThirdPartyNpmPackageName("npm:foo@git+https://evil.example/repo.git")).toBeNull();
		expect(parseThirdPartyNpmPackageName("npm:foo\nbar")).toBeNull();
		expect(parseThirdPartyNpmPackageName("npm:pi-cool-ext")).toBe("pi-cool-ext");
		expect(parseThirdPartyNpmPackageName("npm:@community/ext@1.2.0")).toBe("@community/ext");
		expect(buildNpmLatestUrl("@community/ext")).toBe("https://registry.npmjs.org/@community%2Fext/latest");
		expect(() => buildNpmLatestUrl("../evil")).toThrow();
	});
});

describe("checkThirdPartyNpmUpdates security and semver boundaries", () => {
	it("rejects registry redirects, skips untrusted project packages, and avoids downgrade false positives", async () => {
		const projectDir = makeTempDir("drone-npm-untrusted-");
		const pkgDir = makeTempDir("drone-npm-newer-");
		writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ version: "2.0.0" }));
		const { manager } = createFakeManager(
			[
				{ source: "npm:community-ext", scope: "user" },
				{ source: "npm:proj-ext", scope: "project" },
			],
			{ "npm:community-ext": pkgDir, "npm:proj-ext": pkgDir },
		);
		const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			expect(init?.redirect).toBe("error");
			return new Response(JSON.stringify({ version: "1.9.0" }), { status: 200 });
		}) as unknown as typeof fetch;

		const results = await checkThirdPartyNpmUpdates(
			{
				packageManagerFactory: () => manager,
				fetchImpl,
				isProjectTrusted: () => false,
			},
			projectDir,
		);
		expect(results).toHaveLength(1);
		expect(results[0]?.packageName).toBe("community-ext");
		expect(results[0]?.updateAvailable).toBe(false);
	});

	it("checks only third-party npm packages and reports updateAvailable & registry errors safely", async () => {
		const pkgDir = makeTempDir("drone-npm-check-");
		writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ version: "1.0.0" }));
		const { manager } = createFakeManager(
			[
				{ source: "npm:community-ext", scope: "user" },
				{ source: "npm:broken-ext@1.0.0", scope: "user" },
				{ source: "npm:@gyoungwe/pi-zotero", scope: "user" },
				{ source: "/tmp/local-ext", scope: "user" },
			],
			{ "npm:community-ext": pkgDir },
		);
		const fetchImpl = vi.fn(async (url: string | URL | Request) => {
			const href = String(url);
			if (href.endsWith("/community-ext/latest")) {
				return new Response(JSON.stringify({ version: "1.4.0" }), { status: 200 });
			}
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		const results = await checkThirdPartyNpmUpdates({
			packageManagerFactory: () => manager,
			fetchImpl,
		});

		expect(results).toHaveLength(2);
		expect(results[0]).toEqual({
			source: "npm:community-ext",
			packageName: "community-ext",
			scope: "user",
			currentVersion: "1.0.0",
			latestVersion: "1.4.0",
			updateAvailable: true,
		});
		expect(results[1]).toMatchObject({
			source: "npm:broken-ext@1.0.0",
			packageName: "broken-ext",
			currentVersion: "1.0.0",
			latestVersion: null,
			updateAvailable: false,
			error: "npm registry HTTP 404",
		});
	});
});

describe("updateThirdPartyNpmPackage", () => {
	it("updates a third-party npm package in place and rejects first-party or untrusted project scope", async () => {
		const projectDir = makeTempDir("drone-npm-proj-");
		const pkgDir = join(projectDir, "ext");
		mkdirSync(pkgDir, { recursive: true });
		writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ version: "1.0.0" }));
		const { manager, update } = createFakeManager(
			[
				{ source: "npm:community-ext", scope: "user" },
				{ source: "npm:proj-ext", scope: "project" },
			],
			{ "npm:community-ext": pkgDir, "npm:proj-ext": pkgDir },
		);

		await expect(
			updateThirdPartyNpmPackage({ packageManagerFactory: () => manager }, "npm:@gyoungwe/pi-zotero", "user"),
		).rejects.toThrow(/First-party or built-in/);

		await expect(
			updateThirdPartyNpmPackage(
				{ packageManagerFactory: () => manager, isProjectTrusted: () => false },
				"npm:proj-ext",
				"project",
				projectDir,
			),
		).rejects.toThrow(/not trusted/);

		await expect(
			updateThirdPartyNpmPackage(
				{ packageManagerFactory: () => manager, isProjectTrusted: () => true },
				"npm:proj-ext",
				"project",
				"relative/path",
			),
		).rejects.toThrow(/absolute project directory/);

		const updated = await updateThirdPartyNpmPackage(
			{ packageManagerFactory: () => manager, isProjectTrusted: () => true },
			"npm:community-ext",
			"user",
		);
		expect(update).toHaveBeenCalledWith("npm:community-ext");
		expect(updated.previousVersion).toBe("1.0.0");
		expect(updated.version).toBe("2.0.0");
		expect(updated.receipt.status).toBe("succeeded");
	});

	it("updates pinned npm:<pkg>@<ver> via installAndPersist without calling removeAndPersist", async () => {
		const pkgDir = makeTempDir("drone-npm-pinned-");
		writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ version: "1.0.0" }));
		const { manager, installAndPersist, removeAndPersist } = createFakeManager(
			[{ source: "npm:pinned-ext@1.0.0", scope: "user" }],
			{ "npm:pinned-ext@1.0.0": pkgDir, "npm:pinned-ext": pkgDir },
		);

		const res = await updateThirdPartyNpmPackage(
			{ packageManagerFactory: () => manager },
			"npm:pinned-ext@1.0.0",
			"user",
		);
		expect(installAndPersist).toHaveBeenCalledWith("npm:pinned-ext", { local: false });
		expect(removeAndPersist).not.toHaveBeenCalled();
		expect(res.previousVersion).toBe("1.0.0");
		expect(res.version).toBe("2.1.0");
	});
});
