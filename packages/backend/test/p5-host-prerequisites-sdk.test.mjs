// Z3 — the P5 host prerequisites, accepted against the real host runtime.
//
// The mechanism modules are unit-tested against fakes. This file is the
// acceptance that a really installed package (with its own content hash
// computed by the host's own function) and the real host session composition
// behave the way the mechanism assumes: a restricted owner that is denied
// without identity, reopens under a fresh scope, and stops on revoke.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { installedPackageHash } from "../../desktop/src/main/ui-plugins/installed-package-sources";
import { createBackend } from "../src/create-backend";
import { p5FactSummary } from "../src/plugins/p5-facts";
import { attachFactOwner } from "../src/plugins/p5-owner-attachments";
import { createP5HostComposition, p5ScopeOf } from "../src/services/p5-host-composition";
import { StorageRegistry } from "../src/storage/registry";

const repo = resolve(import.meta.dirname, "../../..");
const runtimeDirectory = join(repo, `packages/desktop/plugin-runtime/${process.platform}-${process.arch}`);
const missingRuntime = join(repo, "packages/desktop/plugin-runtime/does-not-exist");

function requireRealRuntime() {
	if (!existsSync(runtimeDirectory))
		throw new Error(`NOT_RUN: the real runtime artifact is missing at ${runtimeDirectory}`);
	return runtimeDirectory;
}

it("reports NOT_RUN instead of passing when a real artifact is missing", () => {
	expect(() => {
		if (!existsSync(missingRuntime))
			throw new Error(`NOT_RUN: the real runtime artifact is missing at ${missingRuntime}`);
	}).toThrow("NOT_RUN");
});

/** A minimal installed package: a real directory with a real content hash. */
async function installPackage(root, name) {
	const pkg = join(root, "package");
	await mkdir(pkg, { recursive: true });
	await writeFile(join(pkg, "package.json"), JSON.stringify({ name, version: "0.1.0", type: "module" }));
	await writeFile(join(pkg, "runtime.mjs"), `export default async ()=>({operations:{}});`);
	return pkg;
}

function factMetadata(id) {
	return {
		id,
		kind: "compute",
		entityId: "entity-1",
		at: "2026-11-22T00:00:00Z",
		status: "succeeded",
		artifactRefs: [],
		runReceiptRef: null,
		decisionKind: null,
		basis: [],
	};
}

function compositionFor(directory) {
	const registry = new StorageRegistry();
	const state = { allowed: true };
	const composition = createP5HostComposition(
		{ userDataDir: join(directory, "agent"), storageRegistry: registry },
		{ authorize: async () => state.allowed },
	);
	return { composition, state };
}

async function openLiveHost(directory) {
	const agentDir = join(directory, "agent");
	await mkdir(agentDir, { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "p5-prereq-offline", tokensPerSecond: 0 });
	modelRuntime.registerNativeProvider(faux.provider);
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	const backend = createBackend({
		projectTrust: false,
		permissionGates: false,
		desktopIntegration: {
			appendSystemPrompt: [],
			additionalSkillPaths: [],
			pluginRuntimeDirectory: runtimeDirectory,
		},
	});
	backend.sessions.modelRuntime = modelRuntime;
	return {
		backend,
		service: backend.sessions,
		open: async (name) => {
			const cwd = join(directory, name);
			await mkdir(cwd, { recursive: true });
			return {
				meta: await backend.sessions.createSession({
					cwd,
					provider: faux.provider.id,
					modelId: faux.getModel().id,
				}),
			};
		},
	};
}

async function scopeIdentity(host, directory, primaryPackage, caller) {
	// A source without a content identity has no scope at all, so the host
	// refuses to attach a fact owner rather than inventing one.
	expect(p5ScopeOf({ pluginId: "fixture", packageRoot: primaryPackage }, caller)).toBeUndefined();

	const contentHash = installedPackageHash(primaryPackage);
	const source = { pluginId: "@example/p5-primary", packageRoot: primaryPackage, contentHash };
	const scope = p5ScopeOf(source, caller);
	expect(contentHash).toMatch(/^[a-f0-9]{64}$/);
	expect(scope).toBeDefined();
	expect(scope.workspaceId).toBe(caller.scope.workspaceId);
	expect(scope.sessionId).toBe(caller.scope.sessionId);
	expect(scope.callerSourceHash).toBe(contentHash);
	expect(scope.providerSourceHash).toBe(contentHash);

	const otherPackage = await installPackage(join(directory, "other"), "p5-other");
	const other = p5ScopeOf(
		{
			pluginId: "fixture",
			packageRoot: otherPackage,
			contentHash: installedPackageHash(otherPackage),
		},
		caller,
	);
	expect(other.callerSourceHash).not.toBe(scope.callerSourceHash);

	const reopenedSession = await host.open("project-2");
	const reopenedCaller = host.service.getPluginCallerContext(reopenedSession.meta.sessionId);
	const reopened = p5ScopeOf(source, reopenedCaller);
	expect(reopened.sessionId).not.toBe(scope.sessionId);
	expect(reopened.callerSourceHash).toBe(scope.callerSourceHash);
	return { source, scope, reopened };
}

async function deliveryAndRevoke(composition, state, source, caller, scope, reopened) {
	const facts = composition.facts;
	const metadata = factMetadata("fact-1");
	await facts.append(scope, { ...metadata, summary: p5FactSummary(metadata) });
	expect((await facts.read(scope, { after: null, limit: 64 })).facts).toHaveLength(1);
	expect((await facts.read(reopened, { after: null, limit: 64 })).facts).toHaveLength(0);

	const delivered = [];
	const owner = {
		cursor: async () => null,
		deliver: async (batch) => {
			delivered.push(batch.facts.map((fact) => fact.id));
			return { cursor: batch.facts.at(-1).id };
		},
	};
	const attachment = attachFactOwner(
		composition.factOwners,
		owner,
		source,
		caller,
		new AbortController().signal,
	);
	await vi.waitFor(() => expect(delivered.length).toBeGreaterThan(0));
	expect(delivered.flat()).toContain("fact-1");

	state.allowed = false;
	delivered.length = 0;
	const revoked = attachFactOwner(
		composition.factOwners,
		owner,
		source,
		caller,
		new AbortController().signal,
	);
	await new Promise((done) => setTimeout(done, 50));
	expect(delivered).toHaveLength(0);

	state.allowed = true;
	await revoked.release();
	await attachment.release();
	delivered.length = 0;
	const second = factMetadata("fact-2");
	await facts.append(scope, { ...second, summary: p5FactSummary(second) });
	await new Promise((done) => setTimeout(done, 50));
	expect(delivered).toHaveLength(0);
	expect((await facts.read(scope, { after: null, limit: 64 })).facts).toHaveLength(2);
}

it("a restricted owner is denied without an identity, reopens under a fresh scope, and stops on revoke", async () => {
	const directory = await realpath(await mkdtemp(join(tmpdir(), "drone-p5-prereq-sdk-")));
	requireRealRuntime();
	let host;
	try {
		const primaryPackage = await installPackage(join(directory, "primary"), "p5-primary");
		host = await openLiveHost(directory);
		const session = await host.open("project-1");
		const caller = host.service.getPluginCallerContext(session.meta.sessionId);
		expect(caller).toBeDefined();

		const { source, scope, reopened } = await scopeIdentity(host, directory, primaryPackage, caller);
		const { composition, state } = compositionFor(directory);
		await deliveryAndRevoke(composition, state, source, caller, scope, reopened);
	} finally {
		await host?.backend.dispose();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await rm(directory, { recursive: true, force: true });
	}
}, 180000);
