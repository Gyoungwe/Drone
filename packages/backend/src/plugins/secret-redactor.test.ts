import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AccountStore } from "../extensions/account-store";
import { HostCredentialVault } from "../extensions/credential-vault";
import { HostMcpTransportPool } from "../session-engine/mcp-transport-pool";
import { localFileKeyProtector } from "../storage/host-signing-key";
import { GrantService } from "./grant-service";
import { buildSanitizedChildEnv, SecretInjector } from "./secret-injector";
import { ControlledSkillRunner } from "./skill-runner";
import { REDACTED_PLACEHOLDER, SecretRedactor } from "./stream-redactor";

const CANARY = "sk_canary_9xA7/+=secret_2026!";
const ROTATED_CANARY = "sk_old_rotated_canary_778899!";

it("achieves 0 canary leaks across chunk boundaries, URL encoding, Base64, Error objects, and rotated secrets", () => {
	const redactor = new SecretRedactor();
	const unregister = redactor.register(CANARY, "active-key");
	redactor.retainRetired(ROTATED_CANARY);

	const urlEncoded = encodeURIComponent(CANARY);
	const b64 = Buffer.from(CANARY, "utf8").toString("base64");
	const b64url = Buffer.from(CANARY, "utf8").toString("base64url");

	const payload = [
		`raw=${CANARY}`,
		`url=${urlEncoded}`,
		`b64=${b64}`,
		`b64url=${b64url}`,
		`old=${ROTATED_CANARY}`,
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
		expect(output).not.toContain(b64);
		expect(output).not.toContain(b64url);
		expect(output).not.toContain(ROTATED_CANARY);
		expect(output).toContain(REDACTED_PLACEHOLDER);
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
			LD_PRELOAD: "/evil.so",
			DYLD_INSERT_LIBRARIES: "/evil.dylib",
			BASH_ENV: "/evil.sh",
			PYTHONSTARTUP: "/evil.py",
			UNRELATED_SECRET: "should_not_leak",
		},
		{ NCBI_API_KEY: CANARY, LD_AUDIT: "/bad.so" },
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

it("runs verified package skill script with sanitized env and 0-leak streaming redaction", async ({
	onTestFinished,
}) => {
	const dir = await mkdtemp(join(tmpdir(), "drone-skill-runner-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	await writeFile(
		join(dir, "echo-secret.mjs"),
		`const k = process.env.NCBI_API_KEY || "";\nfor (const ch of "KEY=" + k + "\\n") process.stdout.write(ch);\n`,
		"utf8",
	);
	const vault = new HostCredentialVault(join(dir, "vault.enc"), () => localFileKeyProtector);
	const store = new AccountStore(vault);
	const grants = new GrantService(dir);
	const redactor = new SecretRedactor();
	const runner = new ControlledSkillRunner(new SecretInjector(store, grants, redactor), grants, redactor);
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
	const result = await runner.run({
		pluginRevisionDir: dir,
		entryRelativePath: "echo-secret.mjs",
		command: process.execPath,
		args: [],
		cwd: dir,
		consumerId: "pack-1",
		provider: "ncbi",
	});
	expect(result.exitCode).toBe(0);
	expect(result.injectedCount).toBe(1);
	expect(result.stdout).not.toContain(CANARY);
	expect(result.stdout).toContain(REDACTED_PLACEHOLDER);
	await expect(
		runner.run({
			pluginRevisionDir: dir,
			entryRelativePath: "../outside.mjs",
			command: process.execPath,
			args: [],
			cwd: dir,
			consumerId: "pack-1",
		}),
	).rejects.toThrow(/escapes/i);
});
