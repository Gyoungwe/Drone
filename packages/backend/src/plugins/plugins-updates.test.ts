import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type {
	PluginPreviewResult,
	PluginsCheckUpdatesResult,
	PluginsInstallResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { createPluginHandlers } from "../nsh-host/handlers/plugins";
import {
	createDefaultPluginAccountsDeps,
	createPluginAccountHandlers,
} from "../nsh-host/handlers/plugins-accounts";
import type { NshHostContext } from "../nsh-host/types";
import {
	assertValidScienceCommit,
	defaultScienceArchiveUrl,
	getSciencePack,
	materializeBuiltinPackFiles,
	PluginInstallTransactionManager,
	resolveScienceCacheDir,
	SCIENCE_SKILLS_BASELINE_COMMIT,
	SCIENCE_SKILLS_COMMIT,
} from "./index";
import { pruneOldScienceCacheDirs } from "./science-fetch";

const tempDirs: string[] = [];
const NEW_SHA_1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEW_SHA_2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SAFE_DNS = async () => ["140.82.121.6"];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		if (d) await rm(d, { recursive: true, force: true });
	}
});

function createTarGz(files: Record<string, string>): Buffer {
	const chunks: Buffer[] = [];
	for (const [path, content] of Object.entries(files)) {
		const data = Buffer.from(content, "utf8");
		const header = Buffer.alloc(512, 0);
		header.write(path, 0, Math.min(path.length, 100), "utf8");
		header.write("0000644\0", 100, 8, "ascii");
		header.write("0000000\0", 108, 8, "ascii");
		header.write("0000000\0", 116, 8, "ascii");
		header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
		header.write("00000000000\0", 136, 12, "ascii");
		header.fill(0x20, 148, 156);
		header.write("0", 156, 1, "ascii");
		header.write("ustar\0", 257, 6, "ascii");
		header.write("00", 263, 2, "ascii");
		let sum = 0;
		for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
		header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
		chunks.push(header, data);
		const pad = (512 - (data.length % 512)) % 512;
		if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
	}
	chunks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(chunks));
}

function makePackArchive(packId: string, markerText: string): Buffer {
	const pack = getSciencePack(packId);
	if (!pack) throw new Error(`Missing pack ${packId}`);
	const files: Record<string, string> = {};
	for (const skillId of pack.skills) {
		files[`science-skills-main/skills/${skillId}/SKILL.md`] =
			`---\nname: ${skillId}\ndescription: ${markerText}\n---\n# ${skillId}\n${markerText}\n`;
	}
	return createTarGz(files);
}

function makeCtx(agentDir: string): NshHostContext {
	return {
		agentDir,
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		backend: {},
		emitEvent: vi.fn(),
	};
}

async function seedLocalPlugin(localDir: string, domains: readonly string[]): Promise<void> {
	await mkdir(join(localDir, "skills", "s1"), { recursive: true });
	await writeFile(
		join(localDir, "skills", "s1", "SKILL.md"),
		"---\nname: s1\ndescription: S1\n---\n",
		"utf8",
	);
	await writeFile(
		join(localDir, "plugin.json"),
		JSON.stringify({ name: "drift-test", version: "1.0.0" }),
		"utf8",
	);
	await writeFile(
		join(localDir, "auth.json"),
		JSON.stringify({ providers: { ncbi: { domains, envKeys: ["NCBI_API_KEY"] } } }),
		"utf8",
	);
}

it("preserves SCIENCE_SKILLS_COMMIT baseline and rejects invalid / path-traversal SHAs", () => {
	expect(SCIENCE_SKILLS_BASELINE_COMMIT).toBe("370f8f33");
	expect(SCIENCE_SKILLS_COMMIT).toBe("370f8f33");
	expect(assertValidScienceCommit()).toBe("370f8f33");
	expect(assertValidScienceCommit(NEW_SHA_1)).toBe(NEW_SHA_1);
	expect(defaultScienceArchiveUrl(NEW_SHA_1)).toContain(`/tar.gz/${NEW_SHA_1}`);

	for (const bad of ["../etc", "main", "370f8f34", "ZZZZ".repeat(10), "abc", `${NEW_SHA_1}/../x`]) {
		expect(() => assertValidScienceCommit(bad)).toThrow(/Invalid science-skills commit SHA/u);
		expect(() => resolveScienceCacheDir("/tmp/agent", bad)).toThrow(/Invalid science-skills commit SHA/u);
	}
});

it("keeps at most 2 cached science-skills commit directories", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "science-cache-prune-"));
	tempDirs.push(agentDir);
	const pack = getSciencePack("clinical");
	if (!pack) throw new Error("missing clinical pack");
	const archiveFetcher = vi.fn(async (url: string) => makePackArchive("clinical", url));

	await materializeBuiltinPackFiles(agentDir, pack, {
		archiveFetcher,
		commitSha: SCIENCE_SKILLS_BASELINE_COMMIT,
	});
	await materializeBuiltinPackFiles(agentDir, pack, { archiveFetcher, commitSha: NEW_SHA_1 });
	await materializeBuiltinPackFiles(agentDir, pack, { archiveFetcher, commitSha: NEW_SHA_2 });

	const cacheEntries = (await readdir(join(agentDir, "drone", "plugins", "cache"))).filter((n) =>
		n.startsWith("science-skills-"),
	);
	expect(cacheEntries.length).toBeLessThanOrEqual(2);
	expect(cacheEntries).toContain(`science-skills-${NEW_SHA_2}`);
});

it("detects science-skills update from baseline 370f8f33, deduplicates upstream checks, and updates cleanly", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "plugins-updates-"));
	tempDirs.push(agentDir);
	const archiveFetcher = vi.fn(async (url: string) =>
		makePackArchive("clinical", url.includes(NEW_SHA_1) ? "v2-updated" : "v1-baseline"),
	);
	const upstreamFetch = vi.fn(
		async () =>
			new Response(JSON.stringify({ sha: NEW_SHA_1, commit: { message: "feat: refresh clinical skills" } }), {
				status: 200,
				headers: { etag: '"e-new"' },
			}),
	) as unknown as typeof fetch;
	const handlers = createPluginHandlers(makeCtx(agentDir), {
		scienceArchiveFetcher: archiveFetcher,
		upstreamFetchOpts: { fetchImpl: upstreamFetch, lookupImpl: SAFE_DNS },
	});
	const preview1 = (await handlers["plugins.preview"]?.({ source: "clinical" })) as PluginPreviewResult;
	const installed = (await handlers["plugins.install"]?.({
		source: "clinical",
		previewDigest: preview1.previewDigest,
	})) as PluginsInstallResult;

	const check = (await handlers["plugins.checkUpdates"]?.({})) as PluginsCheckUpdatesResult;
	expect(check.items).toHaveLength(1);
	expect(check.items[0]).toMatchObject({
		installId: installed.installId,
		pluginKey: "builtin:clinical",
		currentCommit: SCIENCE_SKILLS_BASELINE_COMMIT,
		latestCommit: NEW_SHA_1,
		updateAvailable: true,
		commitMessage: "feat: refresh clinical skills",
	});
	expect(upstreamFetch).toHaveBeenCalledTimes(1);

	await expect(
		handlers["plugins.update"]?.({
			installId: installed.installId,
			previewDigest: "   ",
			targetCommit: NEW_SHA_1,
		}),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });

	await expect(
		handlers["plugins.update"]?.({
			installId: installed.installId,
			previewDigest: preview1.previewDigest,
			targetCommit: "../../etc/passwd",
		}),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });

	const preview2 = (await handlers["plugins.preview"]?.({
		source: "clinical",
		targetCommit: NEW_SHA_1,
	})) as PluginPreviewResult;
	const updated = (await handlers["plugins.update"]?.({
		installId: installed.installId,
		previewDigest: preview2.previewDigest,
		targetCommit: NEW_SHA_1,
	})) as PluginsInstallResult;
	expect(updated.previousCommit).toBe(SCIENCE_SKILLS_BASELINE_COMMIT);
	expect(updated.newCommit).toBe(NEW_SHA_1);
	expect(updated.driftedGrantsFrozen).toBe(0);

	const checkAfter = (await handlers["plugins.checkUpdates"]?.({})) as PluginsCheckUpdatesResult;
	expect(checkAfter.items[0]?.updateAvailable).toBe(false);
	expect(checkAfter.items[0]?.currentCommit).toBe(NEW_SHA_1);
});

it("freezes drifted grants on plugins.update and reports driftedGrantsFrozen", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "plugins-drift-"));
	const localDir = await mkdtemp(join(tmpdir(), "local-plugin-"));
	tempDirs.push(agentDir, localDir);

	await seedLocalPlugin(localDir, ["eutils.ncbi.nlm.nih.gov"]);
	const ctx = makeCtx(agentDir);
	const accountDeps = createDefaultPluginAccountsDeps(agentDir);
	const accountHandlers = createPluginAccountHandlers(ctx, accountDeps);
	const handlers = createPluginHandlers(ctx, { grantService: accountDeps.grantService });

	const p1 = (await handlers["plugins.preview"]?.({ source: localDir })) as PluginPreviewResult;
	const inst = (await handlers["plugins.install"]?.({
		source: localDir,
		previewDigest: p1.previewDigest,
	})) as PluginsInstallResult;
	const conn = (await accountHandlers["accounts.connect"]?.({
		provider: "ncbi",
		method: "api_key",
		secret: "secret-key-123",
		consumerId: inst.pluginKey,
		domains: ["eutils.ncbi.nlm.nih.gov"],
	})) as { grant: { grantId: string } };

	await seedLocalPlugin(localDir, ["eutils.ncbi.nlm.nih.gov", "api.ncbi.nlm.nih.gov"]);
	const p2 = (await handlers["plugins.preview"]?.({ source: localDir })) as PluginPreviewResult;
	const updated = (await handlers["plugins.update"]?.({
		installId: inst.installId,
		previewDigest: p2.previewDigest,
	})) as PluginsInstallResult;
	expect(updated.driftedGrantsFrozen).toBe(1);
	expect(accountDeps.grantService.getGrant(conn.grant.grantId)?.status).toBe("paused_domain_drift");
});

it("rolls back atomically when transaction fails mid-update, preserving previous activeRevision", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "plugins-rollback-"));
	tempDirs.push(agentDir);
	const tx = new PluginInstallTransactionManager(agentDir);
	const pack = getSciencePack("clinical");
	if (!pack) throw new Error("missing clinical pack");
	const archiveFetcher = vi.fn(async (url: string) =>
		makePackArchive("clinical", url.includes(NEW_SHA_1) ? "v2" : "v1"),
	);
	const v2 = await materializeBuiltinPackFiles(agentDir, pack, { archiveFetcher, commitSha: NEW_SHA_1 });
	const handlers = createPluginHandlers(makeCtx(agentDir), { scienceArchiveFetcher: archiveFetcher });
	const p1 = (await handlers["plugins.preview"]?.({ source: "clinical" })) as PluginPreviewResult;
	const installed = (await handlers["plugins.install"]?.({
		source: "clinical",
		previewDigest: p1.previewDigest,
	})) as PluginsInstallResult;
	const prevRecord = tx.store.read().plugins.find((p) => p.installId === installed.installId);
	if (!prevRecord) throw new Error("Expected installed plugin record");

	const p2 = (await handlers["plugins.preview"]?.({
		source: "clinical",
		targetCommit: NEW_SHA_1,
	})) as PluginPreviewResult;
	await expect(
		tx.install(
			{
				manifest: prevRecord.manifest,
				files: v2.files,
				scope: "global",
				expectedPreviewDigest: p2.previewDigest,
				installId: installed.installId,
				upstream: { repo: "google-deepmind/science-skills", ref: "main", commitSha: NEW_SHA_1 },
			},
			{
				beforeCommit: () => {
					throw new Error("Simulated crash before commit");
				},
			},
		),
	).rejects.toThrow("Simulated crash before commit");

	const afterRollback = tx.store.read().plugins.find((p) => p.installId === installed.installId);
	expect(afterRollback?.activeRevision).toBe(prevRecord.activeRevision);
	expect(afterRollback?.upstream?.commitSha).toBe(SCIENCE_SKILLS_BASELINE_COMMIT);
});

it("rejects non-string previewDigest with INVALID_ARGS and freezes grants when a provider is removed", async () => {
	const [agentDir, localDir] = [
		await mkdtemp(join(tmpdir(), "plugins-provider-rm-")),
		await mkdtemp(join(tmpdir(), "local-plugin-rm-")),
	];
	tempDirs.push(agentDir, localDir);
	await seedLocalPlugin(localDir, ["eutils.ncbi.nlm.nih.gov"]);
	const ctx = makeCtx(agentDir);
	const accountDeps = createDefaultPluginAccountsDeps(agentDir);
	const accountHandlers = createPluginAccountHandlers(ctx, accountDeps);
	const handlers = createPluginHandlers(ctx, { grantService: accountDeps.grantService });
	await expect(
		handlers["plugins.install"]?.({ source: localDir, previewDigest: 12345 as unknown as string }),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
	const p1 = (await handlers["plugins.preview"]?.({ source: localDir })) as PluginPreviewResult;
	const inst = (await handlers["plugins.install"]?.({
		source: localDir,
		previewDigest: p1.previewDigest,
	})) as PluginsInstallResult;
	const conn = (await accountHandlers["accounts.connect"]?.({
		provider: "ncbi",
		method: "api_key",
		secret: "secret-key-456",
		consumerId: inst.pluginKey,
		domains: ["eutils.ncbi.nlm.nih.gov"],
	})) as { grant: { grantId: string } };
	await expect(
		handlers["plugins.update"]?.({
			installId: inst.installId,
			previewDigest: { bad: 1 } as unknown as string,
		}),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
	await writeFile(join(localDir, "auth.json"), JSON.stringify({ providers: {} }), "utf8");
	const p2 = (await handlers["plugins.preview"]?.({ source: localDir })) as PluginPreviewResult;
	const updated = (await handlers["plugins.update"]?.({
		installId: inst.installId,
		previewDigest: p2.previewDigest,
	})) as PluginsInstallResult;
	expect(updated.driftedGrantsFrozen).toBe(1);
	expect(accountDeps.grantService.getGrant(conn.grant.grantId)?.status).toBe("paused_domain_drift");
});

it("handles concurrent ENOENT cleanly in pruneOldScienceCacheDirs", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "science-prune-enoent-"));
	tempDirs.push(agentDir);
	const cacheParent = join(agentDir, "drone", "plugins", "cache");
	for (const sha of [SCIENCE_SKILLS_BASELINE_COMMIT, NEW_SHA_1, NEW_SHA_2])
		await mkdir(join(cacheParent, `science-skills-${sha}`), { recursive: true });
	const realpathWithRace = ((p: string) => {
		if (String(p).includes(`science-skills-${SCIENCE_SKILLS_BASELINE_COMMIT}`)) {
			throw Object.assign(new Error("ENOENT: raced deletion"), { code: "ENOENT" });
		}
		return String(p);
	}) as unknown as typeof import("node:fs").realpathSync;
	await expect(pruneOldScienceCacheDirs(agentDir, NEW_SHA_2, realpathWithRace)).resolves.toBeUndefined();
});
