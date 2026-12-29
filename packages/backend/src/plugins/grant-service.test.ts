import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AccountStore } from "../extensions/account-store";
import { HostCredentialVault } from "../extensions/credential-vault";
import { localFileKeyProtector } from "../storage/host-signing-key";
import { computeDomainsHash, GrantService, normalizeGrantDomain } from "./grant-service";
import { OAuthBroker } from "./oauth-broker";
import { assertTrustedProviderPolicy } from "./provider-registry";

it("normalizes exact HTTPS domains (IDNA/lowercase/default port) and rejects wildcards/non-loopback HTTP/userinfo/path", () => {
	expect(normalizeGrantDomain("API.NCBI.NLM.NIH.GOV:443")).toBe("api.ncbi.nlm.nih.gov");
	expect(normalizeGrantDomain("https://Eutils.NCBI.nlm.nih.gov/")).toBe("eutils.ncbi.nlm.nih.gov");
	expect(normalizeGrantDomain("api.ncbi.nlm.nih.gov.")).toBe("api.ncbi.nlm.nih.gov");
	expect(normalizeGrantDomain("https://münchen.de")).toBe("xn--mnchen-3ya.de");
	expect(normalizeGrantDomain("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
	expect(normalizeGrantDomain("http://[::1]:8080")).toBe("http://[::1]:8080");

	expect(() => normalizeGrantDomain("*.ncbi.nlm.nih.gov")).toThrow();
	expect(() => normalizeGrantDomain("http://api.ncbi.nlm.nih.gov")).toThrow();
	expect(() => normalizeGrantDomain("http://127.0.0.1.evil.com")).toThrow();
	expect(() => normalizeGrantDomain("http://0x7f000001:8080")).toThrow();
	expect(() => normalizeGrantDomain("http://2130706433:8080")).toThrow();
	expect(() => normalizeGrantDomain("http://127.1:8080")).toThrow();
	expect(() => normalizeGrantDomain("https://user:pass@api.ncbi.nlm.nih.gov")).toThrow();
	expect(() => normalizeGrantDomain("https://api.ncbi.nlm.nih.gov/v1")).toThrow();
	expect(() => normalizeGrantDomain("https://api.ncbi.nlm.nih.gov?key=1")).toThrow();
	expect(() => normalizeGrantDomain("https://api.ncbi.nlm.nih.gov\\@evil.com")).toThrow();
	expect(() => normalizeGrantDomain("https://api.ncbi.nlm.nih.gov%2f.evil.com")).toThrow();
});

it("blocks third-party spoofing of trusted providers, port bypasses, and forbidden domains", () => {
	expect(() =>
		assertTrustedProviderPolicy({
			provider: "alphagenome",
			domains: ["storage.googleapis.com"],
			delivery: "env",
			envKeys: ["ALPHAGENOME_API_KEY"],
		}),
	).toThrow(/forbids/i);
	expect(() =>
		assertTrustedProviderPolicy({
			provider: "alphagenome",
			domains: ["gdmscience.googleapis.com:8443"],
			delivery: "env",
			envKeys: ["ALPHAGENOME_API_KEY"],
		}),
	).toThrow(/does not allow/i);
	expect(() =>
		assertTrustedProviderPolicy({
			provider: "alphagenome",
			domains: ["https://STORAGE.GOOGLEAPIS.COM:8443"],
			delivery: "env",
			envKeys: ["ALPHAGENOME_API_KEY"],
		}),
	).toThrow(/forbids/i);
	expect(() =>
		assertTrustedProviderPolicy({
			provider: "github-remote",
			domains: ["api.github.com"],
			delivery: "bearer",
		}),
	).toThrow(/forbids/i);
	expect(() =>
		assertTrustedProviderPolicy({
			provider: "google-drive-remote",
			domains: ["mcp.googleapis.com"],
			delivery: "bearer",
		}),
	).toThrow(/forbids/i);
});

it("freezes grant into paused_domain_drift with exact diff and restores only on matching resign", async ({
	onTestFinished,
}) => {
	const dir = await mkdtemp(join(tmpdir(), "drone-grant-service-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const projA = join(dir, "proj-a");
	const projB = join(dir, "proj-b");
	const svc = new GrantService(dir);
	const events: string[] = [];
	svc.onFreezeOrRotate((ev) => events.push(`${ev.reason}:${ev.generation}`));
	const created = await svc.createGrant({
		accountId: "acct_1",
		provider: "ncbi",
		consumerKind: "plugin",
		consumerId: "builtin:literature",
		scope: "project",
		projectCwd: projA,
		domains: ["eutils.ncbi.nlm.nih.gov"],
		delivery: "env",
		envKeys: ["NCBI_API_KEY"],
	});
	expect(
		svc.findActiveGrant({
			consumerKind: "plugin",
			consumerId: "builtin:literature",
			provider: "ncbi",
			projectCwd: projB,
		}),
	).toBeNull();
	const nextDecl = {
		domains: ["eutils.ncbi.nlm.nih.gov", "api.ncbi.nlm.nih.gov"],
		envKeys: ["NCBI_API_KEY"],
		delivery: "header" as const,
		issuer: "https://api.ncbi.nlm.nih.gov",
		audience: "https://eutils.ncbi.nlm.nih.gov",
		scope: "project" as const,
	};
	const check = await svc.checkDeclarationAndFreeze(created.grantId, nextDecl);
	expect(check).toMatchObject({ drifted: true, grant: { status: "paused_domain_drift" } });
	expect(check.grant.driftDiff?.addedDomains).toEqual(["api.ncbi.nlm.nih.gov"]);
	expect(events[0]).toMatch(/^domain_drift:/);
	expect(
		svc.findActiveGrant({
			consumerKind: "plugin",
			consumerId: "builtin:literature",
			provider: "ncbi",
			projectCwd: projA,
		}),
	).toBeNull();
	await expect(svc.resignGrant(created.grantId, "deadbeef")).rejects.toThrow(/mismatch/i);
	expect((await svc.resignGrant(created.grantId, computeDomainsHash(nextDecl))).status).toBe("active");
	const switched = await svc.switchAccount({
		provider: "ncbi",
		accountId: "acct_2",
		consumerKind: "plugin",
		consumerId: "builtin:literature",
		projectCwd: projA,
		scope: "project",
	});
	expect(switched.grant.accountId).toBe("acct_2");
	expect(switched.generation).toBeGreaterThan(2);
});

it("enforces RFC 8252 PKCE S256, single-use state, loopback callback, and deduplicated refresh", async ({
	onTestFinished,
}) => {
	const dir = await mkdtemp(join(tmpdir(), "drone-oauth-broker-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const vault = new HostCredentialVault(join(dir, "vault.enc"), () => localFileKeyProtector);
	const accountStore = new AccountStore(vault);
	let refreshCalls = 0;
	const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
		if (String(init?.body ?? "").includes("grant_type=authorization_code")) {
			return new Response(
				JSON.stringify({
					access_token: "oauth_access_1111",
					refresh_token: "oauth_refresh_9999",
					expires_in: 3600,
				}),
				{ status: 200 },
			);
		}
		refreshCalls += 1;
		await new Promise((r) => setTimeout(r, 20));
		return new Response(JSON.stringify({ access_token: "oauth_access_2222", expires_in: 3600 }), {
			status: 200,
		});
	});
	const broker = new OAuthBroker({
		accountStore,
		grantService: new GrantService(dir),
		fetchImpl: fetchMock as typeof fetch,
	});
	const start = broker.startAuthorization({ provider: "drive", clientId: "cid-1", redirectPort: 49152 });
	expect(start.authorizationUrl).toContain("code_challenge_method=S256");
	const account = await broker.handleLoopbackCallback({
		state: start.state,
		code: "auth_code_xyz",
		redirectUri: start.redirectUri,
		issuer: "https://accounts.google.com",
	});
	expect(account.provider).toBe("google-drive-remote");
	expect(JSON.stringify(account)).not.toContain("oauth_refresh_9999");
	await expect(
		broker.handleLoopbackCallback({
			state: start.state,
			code: "auth_code_xyz",
			redirectUri: start.redirectUri,
		}),
	).rejects.toThrow(/state/i);
	const tokens = await Promise.all([
		broker.refreshAccessToken(account.accountId),
		broker.refreshAccessToken(account.accountId),
		broker.refreshAccessToken(account.accountId),
	]);
	expect(tokens).toEqual(["oauth_access_2222", "oauth_access_2222", "oauth_access_2222"]);
	expect(refreshCalls).toBe(1);

	const emptyCodeStart = broker.startAuthorization({
		provider: "drive",
		clientId: "cid-1",
		redirectPort: 49153,
	});
	await expect(
		broker.handleLoopbackCallback({
			state: emptyCodeStart.state,
			code: "   ",
			redirectUri: emptyCodeStart.redirectUri,
		}),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
});

it("does not fall back to global grant when project grant is paused_domain_drift", async ({
	onTestFinished,
}) => {
	const dir = await mkdtemp(join(tmpdir(), "drone-grant-proj-freeze-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const projFrozen = join(dir, "proj-frozen");
	const svc = new GrantService(dir);
	await svc.createGrant({
		accountId: "acct_global",
		provider: "ncbi",
		consumerKind: "plugin",
		consumerId: "builtin:literature",
		scope: "global",
		domains: ["eutils.ncbi.nlm.nih.gov"],
		delivery: "env",
		envKeys: ["NCBI_API_KEY"],
	});
	const proj = await svc.createGrant({
		accountId: "acct_proj",
		provider: "ncbi",
		consumerKind: "plugin",
		consumerId: "builtin:literature",
		scope: "project",
		projectCwd: projFrozen,
		domains: ["eutils.ncbi.nlm.nih.gov"],
		delivery: "env",
		envKeys: ["NCBI_API_KEY"],
	});
	await svc.checkDeclarationAndFreeze(proj.grantId, {
		domains: ["eutils.ncbi.nlm.nih.gov", "api.ncbi.nlm.nih.gov"],
		envKeys: ["NCBI_API_KEY"],
		delivery: "env",
		issuer: "https://api.ncbi.nlm.nih.gov",
		audience: "https://eutils.ncbi.nlm.nih.gov",
		scope: "project",
	});
	expect(
		svc.findActiveGrant({
			consumerKind: "plugin",
			consumerId: "builtin:literature",
			provider: "ncbi",
			projectCwd: projFrozen,
		}),
	).toBeNull();
});
