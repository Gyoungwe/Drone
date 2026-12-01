// @vitest-environment node
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PluginRuntimeSource } from "@drone/backend";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CandidateGrantSettlement } from "./candidate-grants";
import { installedPackageHash } from "./installed-package-sources";
import { PluginGrantStore, startupPreapproved } from "./plugin-grant-store";

const pluginId = "@example/knowledge";
const dirs = { root: "", staged: "", published: "", data: "", grants: "" };

beforeEach(async () => {
	dirs.root = await realpath(await mkdtemp(join(tmpdir(), "drone-candidate-grants-")));
	dirs.staged = join(dirs.root, "agent", "npm", ".drone-replacement-abc123", "npm", "node_modules");
	dirs.published = join(dirs.root, "agent", "npm", "node_modules");
	dirs.data = join(dirs.root, "vault");
	dirs.grants = join(dirs.root, "profile", "plugin-grants.json");
	await Promise.all(
		[dirs.published, dirs.data, dirname(dirs.grants)].map((path) => mkdir(path, { recursive: true })),
	);
	await writePackage(join(dirs.staged, pluginId), "1.0.0");
});
afterEach(async () => {
	await rm(dirs.root, { recursive: true, force: true });
});

async function writePackage(root: string, version: string) {
	await mkdir(root, { recursive: true });
	await writeFile(join(root, "package.json"), JSON.stringify({ name: pluginId, version }));
	await writeFile(join(root, "runtime.mjs"), "export default async () => ({});\n");
}

function source(packageRoot: string): PluginRuntimeSource {
	return {
		pluginId,
		packageRoot,
		entrypoint: join(packageRoot, "runtime.mjs"),
		contentHash: installedPackageHash(packageRoot),
	};
}

/** The install-time probe: the user allows startup and one directory for the staged candidate. */
async function probeCandidate(store: PluginGrantStore) {
	const candidate = source(join(dirs.staged, pluginId));
	const settlement = new CandidateGrantSettlement(store);
	settlement.stagedAt(dirs.staged);
	settlement.publishesTo(dirs.published);
	await settlement.probing(candidate);
	await store.rememberStartup(pluginId, candidate.contentHash ?? "", candidate.packageRoot);
	await store.remember(pluginId, "files", [dirs.data], candidate.packageRoot);
	return { candidate, settlement };
}

/** The backend publishes the candidate and removes its staging directory. */
async function publish() {
	await mkdir(join(dirs.published, "@example"), { recursive: true });
	await rename(join(dirs.staged, pluginId), join(dirs.published, pluginId));
	await rm(join(dirs.root, "agent", "npm", ".drone-replacement-abc123"), { recursive: true });
}

async function recordedRoots(): Promise<string[]> {
	const file = JSON.parse(await readFile(dirs.grants, "utf8")) as {
		plugins: Record<string, { sourceRoot: string }>;
	};
	return Object.values(file.plugins).map(({ sourceRoot }) => sourceRoot);
}

describe("grants answered for an install candidate", () => {
	it("are not asked again at session start once the package is published", async () => {
		const store = new PluginGrantStore(dirs.grants);
		const { settlement } = await probeCandidate(store);
		await publish();
		await settlement.settle(true);

		const installed = source(join(dirs.published, pluginId));
		await expect(startupPreapproved(store, installed)).resolves.toBe(true);
		await expect(store.recall(pluginId, "files", installed.packageRoot)).resolves.toEqual([dirs.data]);
		await expect(recordedRoots()).resolves.toEqual([installed.packageRoot]);
	});

	it("cannot be borrowed by a same-named plugin from another source", async () => {
		const store = new PluginGrantStore(dirs.grants);
		const { settlement } = await probeCandidate(store);
		await publish();
		await settlement.settle(true);

		const elsewhere = join(dirs.root, "project", ".pi", "npm", "node_modules", pluginId);
		await writePackage(elsewhere, "1.0.0");
		const other = source(elsewhere);
		expect(other.contentHash).toBe(source(join(dirs.published, pluginId)).contentHash);
		await expect(startupPreapproved(store, other)).resolves.toBe(false);
		await expect(store.recall(pluginId, "files", other.packageRoot)).resolves.toBeUndefined();
	});

	it("asks startup again when the installed content changes", async () => {
		const store = new PluginGrantStore(dirs.grants);
		const { settlement } = await probeCandidate(store);
		await publish();
		await settlement.settle(true);

		const installed = join(dirs.published, pluginId);
		await writeFile(join(installed, "runtime.mjs"), "export default async () => ({ changed: true });\n");
		await expect(startupPreapproved(store, source(installed))).resolves.toBe(false);
	});

	it("are dropped when the published content is not what the user approved", async () => {
		const store = new PluginGrantStore(dirs.grants);
		const { settlement } = await probeCandidate(store);
		await publish();
		await writeFile(join(dirs.published, pluginId, "runtime.mjs"), "export default async () => null;\n");
		await settlement.settle(true);

		await expect(recordedRoots()).resolves.toEqual([]);
	});

	it("are dropped when the install fails or rolls back", async () => {
		const store = new PluginGrantStore(dirs.grants);
		const { candidate, settlement } = await probeCandidate(store);
		await expect(recordedRoots()).resolves.toEqual([candidate.packageRoot]);
		await settlement.settle(false);

		await expect(recordedRoots()).resolves.toEqual([]);
		await expect(store.startupApproved(pluginId, candidate.contentHash, candidate.packageRoot)).resolves.toBe(
			false,
		);
		await expect(store.recall(pluginId, "files", candidate.packageRoot)).resolves.toBeUndefined();
	});

	it("leaves a record already bound to another root alone", async () => {
		const store = new PluginGrantStore(dirs.grants);
		const { settlement } = await probeCandidate(store);
		const installed = join(dirs.published, pluginId);
		await store.rememberStartup(pluginId, "other-content", installed);
		await settlement.settle(false);

		await expect(recordedRoots()).resolves.toEqual([installed]);
	});

	it("refuses a probed source outside the staging directory", async () => {
		const settlement = new CandidateGrantSettlement(new PluginGrantStore(dirs.grants));
		settlement.stagedAt(dirs.staged);
		const outside = join(dirs.root, "outside");
		await writePackage(outside, "1.0.0");
		await expect(settlement.probing(source(outside))).rejects.toThrow("outside its staging directory");
	});
});

describe("candidate grant settlement hardening", () => {
	it("refuses a symlinked candidate root inside staging that points outside", async () => {
		const settlement = new CandidateGrantSettlement(new PluginGrantStore(dirs.grants));
		settlement.stagedAt(dirs.staged);
		const outside = join(dirs.root, "outside");
		await writePackage(outside, "1.0.0");
		const linked = join(dirs.staged, "@example", "linked");
		await symlink(outside, linked, "dir");
		await expect(
			settlement.probing({
				pluginId: "@example/linked",
				packageRoot: linked,
				entrypoint: join(linked, "runtime.mjs"),
				contentHash: installedPackageHash(outside),
			}),
		).rejects.toThrow("outside its staging directory");
	});

	it("drops staging records and keeps settling when verifying a published root throws", async () => {
		const store = new PluginGrantStore(dirs.grants);
		const secondId = "@example/second";
		const secondStaged = join(dirs.staged, secondId);
		await writePackage(secondStaged, "1.0.0");
		const first = source(join(dirs.staged, pluginId));
		const second = { ...source(secondStaged), pluginId: secondId };
		const settlement = new CandidateGrantSettlement(store);
		settlement.stagedAt(dirs.staged);
		settlement.publishesTo(dirs.published);
		await settlement.probing(first);
		await settlement.probing(second);
		await store.rememberStartup(pluginId, first.contentHash ?? "", first.packageRoot);
		await store.rememberStartup(secondId, second.contentHash ?? "", second.packageRoot);
		await mkdir(join(dirs.published, "@example"), { recursive: true });
		await symlink(join(dirs.published, pluginId), join(dirs.published, pluginId), "dir");
		await rename(secondStaged, join(dirs.published, secondId));
		await rm(join(dirs.root, "agent", "npm", ".drone-replacement-abc123"), { recursive: true });

		await settlement.settle(true);
		await expect(recordedRoots()).resolves.toEqual([join(dirs.published, secondId)]);
		await expect(store.startupApproved(pluginId, first.contentHash, first.packageRoot)).resolves.toBe(false);
	});
});

describe("candidate grant settlement isolation", () => {
	it("does not carry another source's record when the staging modules are redirected to it", async () => {
		const store = new PluginGrantStore(dirs.grants);
		const projectModules = join(dirs.root, "project", ".pi", "npm", "node_modules");
		const project = join(projectModules, pluginId);
		await writePackage(project, "1.0.0");
		await store.rememberStartup(pluginId, installedPackageHash(project), project);
		await store.remember(pluginId, "files", [dirs.data], project);
		await rm(dirs.staged, { recursive: true });
		await symlink(projectModules, dirs.staged, "dir");
		const settlement = new CandidateGrantSettlement(store);
		settlement.stagedAt(dirs.staged);
		settlement.publishesTo(dirs.published);

		const probed = await settlement.probing(source(join(await realpath(dirs.staged), pluginId))).then(
			() => "accepted",
			(error: Error) => error.message,
		);
		await writePackage(join(dirs.published, pluginId), "1.0.0");
		await settlement.settle(true);
		await expect(recordedRoots()).resolves.toEqual([project]);
		expect(probed).toBe("Candidate source is outside its staging directory");
	});

	it("does not carry a record into published modules redirected to another source", async () => {
		const store = new PluginGrantStore(dirs.grants);
		const { settlement } = await probeCandidate(store);
		const projectModules = join(dirs.root, "project", ".pi", "npm", "node_modules");
		await writePackage(join(projectModules, pluginId), "1.0.0");
		await rm(dirs.published, { recursive: true });
		await symlink(projectModules, dirs.published, "dir");
		await settlement.settle(true);

		await expect(recordedRoots()).resolves.toEqual([]);
	});

	it("does not cross-contaminate two packages settling concurrently", async () => {
		const store = new PluginGrantStore(dirs.grants);
		const otherId = "@example/other";
		const otherStaged = join(dirs.root, "agent", "npm", ".drone-replacement-xyz789", "npm", "node_modules");
		const otherData = join(dirs.root, "other-vault");
		await mkdir(otherData, { recursive: true });
		await writePackage(join(otherStaged, otherId), "1.0.0");
		const first = await probeCandidate(store);
		const otherCandidate = { ...source(join(otherStaged, otherId)), pluginId: otherId };
		const otherSettlement = new CandidateGrantSettlement(store);
		otherSettlement.stagedAt(otherStaged);
		otherSettlement.publishesTo(dirs.published);
		await otherSettlement.probing(otherCandidate);
		await store.rememberStartup(otherId, otherCandidate.contentHash ?? "", otherCandidate.packageRoot);
		await store.remember(otherId, "files", [otherData], otherCandidate.packageRoot);

		await publish();
		await Promise.all([first.settlement.settle(true), otherSettlement.settle(false)]);

		const installed = source(join(dirs.published, pluginId));
		await expect(startupPreapproved(store, installed)).resolves.toBe(true);
		await expect(store.recall(pluginId, "files", installed.packageRoot)).resolves.toEqual([dirs.data]);
		await expect(store.recall(otherId, "files", otherCandidate.packageRoot)).resolves.toBeUndefined();
		await expect(recordedRoots()).resolves.toEqual([installed.packageRoot]);
	});
});
