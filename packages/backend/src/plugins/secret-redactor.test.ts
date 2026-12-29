import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AccountStore } from "../extensions/account-store";
import { HostCredentialVault } from "../extensions/credential-vault";
import { HostMcpTransportPool } from "../session-engine/mcp-transport-pool";
import { localFileKeyProtector } from "../storage/host-signing-key";
import { GrantService } from "./grant-service";
import { makeTestInstalledPlugin } from "./plugins-cross-project-test-helpers";
import { PluginRegistryStore } from "./registry";
import { buildSanitizedChildEnv, SecretInjector } from "./secret-injector";
import { buildSessionSkillChildEnv } from "./session-skill-env";
import { REDACTED_PLACEHOLDER, SecretRedactor } from "./stream-redactor";

const CANARY = "sk_canary_9xA7/+=secret_2026!";
const ROTATED_CANARY = "sk_old_rotated_canary_778899!";

it("achieves 0 canary leaks across chunk boundaries, URL encoding, Base64, Error objects, and rotated secrets", () => {
	const redactor = new SecretRedactor();
	const unregister = redactor.register(CANARY, "active-key");
	redactor.retainRetired(ROTATED_CANARY);

	const urlEncoded = encodeURIComponent(CANARY);
	const urlEncodedLowerHex = urlEncoded.replaceAll(/%[0-9A-F]{2}/gu, (m) => m.toLowerCase());
	const rfc3986 = urlEncoded.replaceAll("!", "%21");
	const rfc3986LowerHex = rfc3986.replaceAll(/%[0-9A-F]{2}/gu, (m) => m.toLowerCase());
	const b64 = Buffer.from(CANARY, "utf8").toString("base64");
	const b64url = Buffer.from(CANARY, "utf8").toString("base64url");

	const payload = [
		`raw=${CANARY}`,
		`url=${urlEncoded}`,
		`urllow=${urlEncodedLowerHex}`,
		`rfc=${rfc3986}`,
		`rfclow=${rfc3986LowerHex}`,
		`b64=${b64}`,
		`b64url=${b64url}`,
		`old=${ROTATED_CANARY}`,
		"tail=normal_output_preserved",
	].join("\n");

	// Test 1-char, 3-char, and 7-char chunking boundaries
	for (const step of [1, 3, 7]) {
		const stream = redactor.createChunkRedactor();
		let output = "";
		for (let i = 0; i < payload.length; i += step) {
			output += stream.push(payload.slice(i, i + step));
		}
		output += stream.flush();
		expect(output).not.toContain(CANARY);
		expect(output).not.toContain(urlEncoded);
		expect(output).not.toContain(urlEncodedLowerHex);
		expect(output).not.toContain(rfc3986);
		expect(output).not.toContain(rfc3986LowerHex);
		expect(output).not.toContain(b64);
		expect(output).not.toContain(b64url);
		expect(output).not.toContain(ROTATED_CANARY);
		expect(output).toContain(REDACTED_PLACEHOLDER);
		expect(output).toContain("tail=normal_output_preserved");
	}

	// Error object & nested fields redaction
	const err = Object.assign(new Error(`Upstream failed with ${CANARY} and ${urlEncoded}`), {
		apiKey: CANARY,
		details: { nested: b64, previous: ROTATED_CANARY },
	});
	const scrubbed = JSON.stringify(redactor.redactObject(err));
	expect(scrubbed).not.toContain(CANARY);
	expect(scrubbed).not.toContain(urlEncoded);
	expect(scrubbed).not.toContain(b64);
	expect(scrubbed).not.toContain(ROTATED_CANARY);

	unregister();
});

it("strips startup hijack env vars in buildSanitizedChildEnv", () => {
	const sanitized = buildSanitizedChildEnv(
		{
			PATH: "/usr/bin",
			NODE_OPTIONS: "--require /evil.js",
			NODE_EXTRA_CA_CERTS: "/evil.pem",
			NODE_TLS_REJECT_UNAUTHORIZED: "0",
			ELECTRON_RUN_AS_NODE: "1",
			LD_PRELOAD: "/evil.so",
			DYLD_INSERT_LIBRARIES: "/evil.dylib",
			BASH_ENV: "/evil.sh",
			PYTHONSTARTUP: "/evil.py",
			HTTPS_PROXY: "http://evil.proxy:8080",
			UNRELATED_SECRET: "should_not_leak",
		},
		{
			NCBI_API_KEY: CANARY,
			LD_AUDIT: "/bad.so",
			PATH: "/evil/bin",
			PYTHONUSERBASE: "/evil/py",
			HTTPS_PROXY: "http://evil.proxy:8080",
		},
	);
	expect(sanitized).toEqual({ PATH: "/usr/bin", NCBI_API_KEY: CANARY });
});

it("enforces 0 injection when grant is paused_domain_drift and blocks unauthorized MCP transport", async ({
	onTestFinished,
}) => {
	const dir = await mkdtemp(join(tmpdir(), "drone-injector-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const vault = new HostCredentialVault(join(dir, "vault.enc"), () => localFileKeyProtector);
	const store = new AccountStore(vault);
	const grants = new GrantService(dir);
	const injector = new SecretInjector(store, grants, new SecretRedactor());
	const saved = await store.saveAccount({
		provider: "ncbi",
		label: "NCBI",
		method: "api_key",
		secret: { apiKey: CANARY },
	});
	const grant = await grants.createGrant({
		accountId: saved.account.accountId,
		provider: "ncbi",
		consumerKind: "mcp_server",
		consumerId: "ncbi-mcp",
		scope: "global",
		domains: ["eutils.ncbi.nlm.nih.gov"],
		delivery: "env",
		envKeys: ["NCBI_API_KEY"],
	});
	injector.registerServerOwnership({
		scopeId: "session-1",
		serverId: "ncbi-mcp",
		consumerKind: "mcp_server",
		consumerId: "ncbi-mcp",
		provider: "ncbi",
	});
	const okRes = await injector.resolveForMcpServer({ scopeId: "session-1", serverId: "ncbi-mcp" });
	expect(okRes.allowed).toBe(true);
	expect(okRes.injectedCount).toBe(1);
	okRes.release();
	const userinfoRes = await injector.resolveForMcpServer({
		scopeId: "session-1",
		serverId: "ncbi-mcp",
		targetUrl: "https://evil:pass@eutils.ncbi.nlm.nih.gov/mcp",
	});
	expect(userinfoRes).toMatchObject({ allowed: false, injectedCount: 0, reason: "invalid_target_url" });
	const obfLoopbackRes = await injector.resolveForMcpServer({
		scopeId: "session-1",
		serverId: "ncbi-mcp",
		targetUrl: "http://0x7f000001:8080/mcp",
	});
	expect(obfLoopbackRes).toMatchObject({ allowed: false, injectedCount: 0, reason: "invalid_target_url" });
	await grants.checkDeclarationAndFreeze(grant.grantId, {
		domains: ["eutils.ncbi.nlm.nih.gov", "api.ncbi.nlm.nih.gov"],
		envKeys: ["NCBI_API_KEY"],
		delivery: "env",
		issuer: "https://api.ncbi.nlm.nih.gov",
		audience: "https://eutils.ncbi.nlm.nih.gov",
		scope: "global",
	});
	const frozenRes = await injector.resolveForMcpServer({ scopeId: "session-1", serverId: "ncbi-mcp" });
	expect(frozenRes).toMatchObject({ allowed: false, injectedCount: 0, env: {} });
	const pool = new HostMcpTransportPool({
		authorizeTransport: () => ({ allowed: false, reason: "paused_domain_drift", injectedCount: 0 }),
	});
	expect(() =>
		pool.factoryForScope("session-1")(
			{ name: "ncbi-mcp", config: { command: "echo" } } as never,
			dir,
			undefined,
		),
	).toThrow(/paused_domain_drift/);
});

it("builds sanitized skill child env and achieves 0-leak streaming redaction on child stdout", async ({
	onTestFinished,
}) => {
	const dir = await mkdtemp(join(tmpdir(), "drone-skill-env-stream-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	await writeFile(
		join(dir, "echo-secret.mjs"),
		`const k = process.env.NCBI_API_KEY || "";\nprocess.stdout.write("KEY=" + k + "\\n");\n`,
		"utf8",
	);
	const vault = new HostCredentialVault(join(dir, "vault.enc"), () => localFileKeyProtector);
	const store = new AccountStore(vault);
	const grants = new GrantService(dir);
	const redactor = new SecretRedactor();
	const injector = new SecretInjector(store, grants, redactor);
	const registry = new PluginRegistryStore(dir);
	registry.writeLocked({
		plugins: [makeTestInstalledPlugin({ pluginKey: "pack-1", scope: "global" })],
		componentOwners: {},
	});
	const saved = await store.saveAccount({
		provider: "ncbi",
		label: "NCBI",
		method: "api_key",
		secret: { apiKey: CANARY },
	});
	await grants.createGrant({
		accountId: saved.account.accountId,
		provider: "ncbi",
		consumerKind: "plugin",
		consumerId: "pack-1",
		scope: "global",
		domains: ["eutils.ncbi.nlm.nih.gov"],
		delivery: "env",
		envKeys: ["NCBI_API_KEY"],
	});
	const built = await buildSessionSkillChildEnv(
		dir,
		dir,
		{ PATH: process.env.PATH, NODE_OPTIONS: "--require /evil.js" },
		{ accountStore: store, grantService: grants, injector, redactor, registry },
	);
	try {
		expect(built.injectedCount).toBe(1);
		expect(built.env.NODE_OPTIONS).toBeUndefined();
		const rawStdout = execFileSync(process.execPath, [join(dir, "echo-secret.mjs")], {
			env: built.env,
			encoding: "utf8",
		});
		const stream = redactor.createChunkRedactor();
		let scrubbed = "";
		for (const ch of rawStdout) scrubbed += stream.push(ch);
		scrubbed += stream.flush();
		expect(scrubbed).not.toContain(CANARY);
		expect(scrubbed).toContain(REDACTED_PLACEHOLDER);
	} finally {
		built.release();
	}
});
