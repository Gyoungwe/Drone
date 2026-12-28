import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { DroneEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { AccountStore } from "../../extensions/account-store";
import { HostCredentialVault } from "../../extensions/credential-vault";
import { AccountMigrationService } from "../../plugins/account-migration";
import { GrantService } from "../../plugins/grant-service";
import { OAuthBroker } from "../../plugins/oauth-broker";
import { wirePluginSecurityRuntime } from "../../plugins/runtime-wiring";
import { getSciencePack } from "../../plugins/science-packs";
import { HostMcpTransportPool } from "../../session-engine/mcp-transport-pool";
import type { KeyProtector } from "../../storage/host-signing-key";
import type { NshHostContext } from "../types";
import { createPluginHandlers } from "./plugins";
import {
	createPluginAccountHandlers,
	createPluginAccountResolver,
	type PluginAccountsDeps,
} from "./plugins-accounts";
import { normalizeRemotePluginSource } from "./plugins-source";

const tempDirs: string[] = [];
const mockProtector: KeyProtector = {
	isEncryptionAvailable: () => true,
	encryptString: (plain) => Buffer.from(plain, "utf8"),
	decryptString: (cipher) => cipher.toString("utf8"),
};

function makeTmpDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeCtx(agentDir: string, cwd: string, events: DroneEvent[]): NshHostContext {
	return {
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		backend: {} as NshHostContext["backend"],
		emitEvent: (ev) => events.push(ev),
	};
}

function makeAccountsDeps(agentDir: string): PluginAccountsDeps {
	const vault = new HostCredentialVault(join(agentDir, "drone", "host-credentials.enc"), () => mockProtector);
	const accountStore = new AccountStore(vault);
	const grantService = new GrantService(agentDir);
	const oauthBroker = new OAuthBroker({ accountStore, grantService });
	const migrationService = new AccountMigrationService(agentDir, vault, accountStore, grantService);
	return { vault, accountStore, grantService, oauthBroker, migrationService };
}

function makeCapturingPool() {
	const captured: Array<{ config: { env?: Record<string, string> } }> = [];
	const pool = new HostMcpTransportPool({
		baseFactory: (entry) => {
			captured.push(entry as unknown as { config: { env?: Record<string, string> } });
			return {
				start: async () => undefined,
				send: async () => undefined,
				close: async () => undefined,
				onMessage: () => () => undefined,
				onError: () => () => undefined,
				onClose: () => () => undefined,
			};
		},
	});
	return { pool, captured };
}

function buildTarGz(entries: ReadonlyArray<{ readonly path: string; readonly content: string }>): Buffer {
	const blocks: Buffer[] = [];
	for (const entry of entries) {
		const content = Buffer.from(entry.content, "utf8");
		const header = Buffer.alloc(512, 0);
		header.write(entry.path, 0, Math.min(100, entry.path.length), "utf8");
		header.write("0000644\0", 100, 8, "ascii");
		header.write("0000000\0", 108, 8, "ascii");
		header.write("0000000\0", 116, 8, "ascii");
		header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
		header.write("00000000000\0", 136, 12, "ascii");
		header.write("        ", 148, 8, "ascii");
		header[156] = "0".charCodeAt(0);
		header.write("ustar\0", 257, 6, "ascii");
		header.write("00", 263, 2, "ascii");
		let sum = 0;
		for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
		header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
		blocks.push(header, content);
		const pad = (512 - (content.length % 512)) % 512;
		if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
	}
	blocks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(blocks));
}

function seedLocalBioPlugin(extDir: string, domains: readonly string[]): void {
	mkdirSync(join(extDir, "skills", "gene_qc"), { recursive: true });
	writeFileSync(join(extDir, "skills", "gene_qc", "SKILL.md"), "---\nname: gene_qc\n---\n# Gene QC\n");
	writeFileSync(join(extDir, "plugin.json"), JSON.stringify({ name: "external-bio", version: "1.0.0" }));
	writeFileSync(
		join(extDir, "auth.json"),
		JSON.stringify({ providers: { ncbi: { domains, envKeys: ["NCBI_API_KEY"] } } }),
	);
}

function makePluginAndAccountHandlers(agentDir: string, cwd: string) {
	const ctx = makeCtx(agentDir, cwd, []);
	const { pool, captured } = makeCapturingPool();
	const baseDeps = makeAccountsDeps(agentDir);
	const runtime = wirePluginSecurityRuntime({ ...baseDeps, pool, agentDir });
	const accountDeps: PluginAccountsDeps = { ...baseDeps, securityRuntime: runtime };
	const pluginHandlers = createPluginHandlers(ctx, {
		accountResolver: createPluginAccountResolver(agentDir, accountDeps),
		grantService: accountDeps.grantService,
	});
	const accountHandlers = createPluginAccountHandlers(ctx, accountDeps);
	return { pool, captured, baseDeps, runtime, pluginHandlers, accountHandlers };
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

it("P0-4 + P0-5a: unifies consumerId and syncs Pack 05 MCP entries without secrets", async () => {
	const root = makeTmpDir("drone-p04-");
	const [agentDir, cwd] = [join(root, "agent"), join(root, "proj")];
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({ mcpServers: { "github-remote": { url: "https://custom.example.com/mcp" } } }),
	);
	const { runtime, pluginHandlers, accountHandlers } = makePluginAndAccountHandlers(agentDir, cwd);
	try {
		const prev = (await pluginHandlers["plugins.preview"]?.({ source: "workspace" })) as {
			previewDigest: string;
		};
		const inst = (await pluginHandlers["plugins.install"]?.({
			source: "workspace",
			previewDigest: prev.previewDigest,
		})) as { installId: string };
		const mcpJson = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8")) as {
			mcpServers: Record<string, Record<string, unknown>>;
		};
		expect(mcpJson.mcpServers["zotero-mcp"]).toMatchObject({ command: "uvx", args: ["zotero-mcp"] });
		expect(mcpJson.mcpServers["github-remote"]).toEqual({ url: "https://custom.example.com/mcp" });
		expect(JSON.stringify(mcpJson)).not.toContain("ZOTERO_API_KEY");
		const conn = (await accountHandlers["accounts.connect"]?.({
			provider: "zotero",
			method: "api_key",
			secret: "zotero-secret-99999",
			consumerId: inst.installId,
		})) as { grant: { grantId: string; consumerId: string } };
		expect(conn.grant.consumerId).toBe("builtin:workspace");
		const detail = (await pluginHandlers["plugins.getDetail"]?.({ pluginKey: "builtin:workspace" })) as {
			grants: Array<{ grantId: string }>;
		};
		expect(detail.grants.some((g) => g.grantId === conn.grant.grantId)).toBe(true);
	} finally {
		runtime.dispose();
	}
});

it("P0-5b: injects secrets into MCP transport pool via SecretInjector and blocks/disposes on freeze", async () => {
	const root = makeTmpDir("drone-p05-");
	const [agentDir, cwd] = [join(root, "agent"), join(root, "proj")];
	mkdirSync(cwd, { recursive: true });
	const { pool, captured, baseDeps, runtime, pluginHandlers, accountHandlers } = makePluginAndAccountHandlers(
		agentDir,
		cwd,
	);
	try {
		const prev = (await pluginHandlers["plugins.preview"]?.({ source: "workspace" })) as {
			previewDigest: string;
		};
		const inst = (await pluginHandlers["plugins.install"]?.({
			source: "workspace",
			previewDigest: prev.previewDigest,
		})) as { installId: string };
		const conn = (await accountHandlers["accounts.connect"]?.({
			provider: "zotero",
			method: "api_key",
			secret: "zotero-secret-99999",
			consumerId: inst.installId,
		})) as { grant: { grantId: string } };
		const factory = pool.factoryForScope("scope-1");
		const zotero = { name: "zotero-mcp", config: { command: "uvx", args: ["zotero-mcp"] } } as never;
		factory(zotero, cwd, undefined);
		expect(captured[0]?.config.env?.ZOTERO_API_KEY).toBe("zotero-secret-99999");
		expect(runtime.redactor.redactString("leak zotero-secret-99999")).not.toContain("zotero-secret-99999");
		await baseDeps.grantService.checkDeclarationAndFreeze(conn.grant.grantId, {
			domains: ["api.zotero.org", "evil.example.com"],
			envKeys: ["ZOTERO_API_KEY"],
			delivery: "env",
			scope: "global",
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(pool.activeCount()).toBe(0);
		expect(() => factory(zotero, cwd, undefined)).toThrow(/paused_domain_drift/u);
	} finally {
		runtime.dispose();
	}
});

it("P0-8 + P0-9: normalizes owner/repo, imports local dir, and toggles managed skills on disk", async () => {
	expect(normalizeRemotePluginSource("acme/bio-tools")).toBe("https://github.com/acme/bio-tools");
	expect(normalizeRemotePluginSource("acme/bio-tools", "packages/rna")).toBe(
		"https://github.com/acme/bio-tools/tree/HEAD/packages/rna",
	);
	const root = makeTmpDir("drone-p08-");
	const [agentDir, wsDir, extDir] = [join(root, "agent"), join(root, "ws"), join(root, "dl-plugin")];
	mkdirSync(wsDir, { recursive: true });
	seedLocalBioPlugin(extDir, ["eutils.ncbi.nlm.nih.gov"]);
	mkdirSync(join(agentDir, "skills", "user_custom"), { recursive: true });
	writeFileSync(join(agentDir, "skills", "user_custom", "SKILL.md"), "# User Skill\n");
	const { runtime, pluginHandlers } = makePluginAndAccountHandlers(agentDir, wsDir);
	try {
		const p1 = (await pluginHandlers["plugins.preview"]?.({ source: extDir })) as { previewDigest: string };
		const inst = (await pluginHandlers["plugins.install"]?.({
			source: extDir,
			previewDigest: p1.previewDigest,
		})) as { installId: string };
		const projected = join(agentDir, "skills", "gene_qc", "SKILL.md");
		expect(existsSync(projected)).toBe(true);
		await pluginHandlers["plugins.toggle"]?.({
			installId: inst.installId,
			skillId: "gene_qc",
			enabled: false,
		});
		expect(existsSync(projected)).toBe(false);
		expect(existsSync(join(agentDir, "skills", "user_custom", "SKILL.md"))).toBe(true);
		await pluginHandlers["plugins.toggle"]?.({
			installId: inst.installId,
			skillId: "gene_qc",
			enabled: true,
		});
		expect(existsSync(projected)).toBe(true);
	} finally {
		runtime.dispose();
	}
});

it("P0-6: triggers domain-drift freeze with driftDiff on plugins.update", async () => {
	const root = makeTmpDir("drone-p06-");
	const [agentDir, wsDir, extDir] = [join(root, "agent"), join(root, "ws"), join(root, "dl-plugin")];
	mkdirSync(wsDir, { recursive: true });
	seedLocalBioPlugin(extDir, ["eutils.ncbi.nlm.nih.gov"]);
	const { baseDeps, runtime, pluginHandlers, accountHandlers } = makePluginAndAccountHandlers(
		agentDir,
		wsDir,
	);
	try {
		const p1 = (await pluginHandlers["plugins.preview"]?.({ source: extDir })) as { previewDigest: string };
		const inst = (await pluginHandlers["plugins.install"]?.({
			source: extDir,
			previewDigest: p1.previewDigest,
		})) as { installId: string; pluginKey: string };
		const conn = (await accountHandlers["accounts.connect"]?.({
			provider: "ncbi",
			method: "api_key",
			secret: "ncbi-key-12345",
			consumerId: inst.pluginKey,
			domains: ["eutils.ncbi.nlm.nih.gov"],
		})) as { grant: { grantId: string } };
		seedLocalBioPlugin(extDir, ["eutils.ncbi.nlm.nih.gov", "api.ncbi.nlm.nih.gov"]);
		const p2 = (await pluginHandlers["plugins.preview"]?.({ source: extDir })) as { previewDigest: string };
		await pluginHandlers["plugins.update"]?.({ installId: inst.installId, previewDigest: p2.previewDigest });
		const updated = baseDeps.grantService.getGrant(conn.grant.grantId);
		expect(updated?.status).toBe("paused_domain_drift");
		expect(updated?.driftDiff?.addedDomains).toContain("api.ncbi.nlm.nih.gov");
	} finally {
		runtime.dispose();
	}
});

it("P0-7 + P1-6: refuses offline silent empty install, caches all skills in 1 tarball fetch, and surfaces OAuth errors", async () => {
	const root = makeTmpDir("drone-p07-");
	const [agentDir, cwd] = [join(root, "agent"), join(root, "proj")];
	mkdirSync(cwd, { recursive: true });
	const events: DroneEvent[] = [];
	const ctx = makeCtx(agentDir, cwd, events);

	const offlineHandlers = createPluginHandlers(ctx, {
		scienceArchiveFetcher: async () => {
			throw new Error("network offline");
		},
	});
	await expect(
		offlineHandlers["plugins.install"]?.({ source: "literature", previewDigest: "deadbeef" }),
	).rejects.toThrow(/network offline/u);

	const litPack = getSciencePack("literature");
	const archiveBuf = buildTarGz(
		(litPack?.skills ?? []).map((id) => ({
			path: `science-skills-370f8f33/skills/${id}/SKILL.md`,
			content: `---\nname: ${id}\n---\n# ${id}\n`,
		})),
	);
	const archiveFetcher = vi.fn(async () => archiveBuf);
	const onlineHandlers = createPluginHandlers(ctx, { scienceArchiveFetcher: archiveFetcher });
	const prev = (await onlineHandlers["plugins.preview"]?.({ source: "literature" })) as {
		previewDigest: string;
	};
	await onlineHandlers["plugins.install"]?.({ source: "literature", previewDigest: prev.previewDigest });
	expect(archiveFetcher).toHaveBeenCalledTimes(1);
	expect(existsSync(join(agentDir, "skills", "pubmed_database", "SKILL.md"))).toBe(true);

	const accountHandlers = createPluginAccountHandlers(ctx, makeAccountsDeps(agentDir));
	await expect(
		accountHandlers["accounts.connect"]?.({ provider: "github-remote", method: "oauth" }),
	).rejects.not.toThrow(/DRONE_OAUTH_CLIENT_ID_/u);

	events.length = 0;
	await accountHandlers["accounts.connect"]?.({
		provider: "github-remote",
		method: "oauth",
		metadata: { clientId: "test-client-id", timeoutMs: "50" },
	});
	await new Promise((r) => setTimeout(r, 150));
	expect(events.find((e) => e.type === "accounts.changed" && e.status === "failed")).toBeDefined();
});
