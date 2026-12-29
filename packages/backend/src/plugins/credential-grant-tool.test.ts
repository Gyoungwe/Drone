import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { BackendServices } from "../create-backend";
import { AccountStore } from "../extensions/account-store";
import { HostCredentialVault } from "../extensions/credential-vault";
import { bridgeBackendEvents } from "../nsh-host/events-bridge";
import { createOpsHandlers } from "../nsh-host/handlers/ops";
import type { DroneEvent } from "../nsh-host/types";
import { ApprovalService } from "../services/approvals";
import { createCredentialGrantTool } from "./credential-grant-tool";
import { GrantService } from "./grant-service";
import { PluginRegistryStore } from "./registry";
import { SecretInjector } from "./secret-injector";
import { SecretRedactor } from "./stream-redactor";

const fakeProtector = {
	encryptString: (text: string) => Buffer.from(text, "utf8"),
	decryptString: (buf: Buffer) => buf.toString("utf8"),
	isEncryptionAvailable: () => true,
};

const tick = () => new Promise((r) => setTimeout(r, 10));

function makeSecurityDeps(dir: string) {
	const vault = new HostCredentialVault(join(dir, "drone", "host-credentials.enc"), () => fakeProtector);
	const accountStore = new AccountStore(vault);
	const grantService = new GrantService(dir);
	const redactor = new SecretRedactor();
	return {
		accountStore,
		grantService,
		injector: new SecretInjector(accountStore, grantService, redactor),
		redactor,
		registry: new PluginRegistryStore(dir),
		warmAccount: vi.fn(async () => undefined),
		disposeMcpServer: vi.fn(async () => undefined),
		reloadMcpSessions: vi.fn(async () => undefined),
		emitAccountsChanged: vi.fn(),
	};
}

function makeFixture() {
	const dir = mkdtempSync(join(tmpdir(), "drone-cred-grant-"));
	const projectA = join(dir, "proj-a");
	const projectB = join(dir, "proj-b");
	mkdirSync(projectA, { recursive: true });
	mkdirSync(projectB, { recursive: true });
	const sec = makeSecurityDeps(dir);
	const approvals = new ApprovalService();
	const gate = approvals.createGate();
	gate.bindSession("sess-cred-1");
	approvals.register("sess-cred-1", gate);
	const emitted: DroneEvent[] = [];
	const detach = bridgeBackendEvents({ approvals } as unknown as Partial<BackendServices>, (e) =>
		emitted.push(e),
	);
	const ops = createOpsHandlers({
		agentDir: dir,
		defaultCwd: projectB,
		workspaceRoots: new Set([projectA, projectB]),
		backend: { approvals } as unknown as Partial<BackendServices>,
		emitEvent: (e) => emitted.push(e),
	});
	const approveAction = ops["ops.approveAction"];
	if (!approveAction) throw new Error("Missing ops.approveAction");
	const tool = createCredentialGrantTool({
		agentDir: dir,
		cwd: projectB,
		confirm: (title, message, meta) => gate.confirm(title, message, meta),
		securityContext: sec,
	});
	const runTool = (id: string, params: Record<string, unknown>) =>
		tool.execute(id, params as never, undefined, undefined, {} as never);
	return {
		...sec,
		projectA,
		projectB,
		approvals,
		emitted,
		approveAction,
		runTool,
		cleanup: () => {
			detach();
			approvals.dispose();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

it("grants cross-project OpenAlex account globally + extra tooluniverse MCP with zero secret exposure and hot reload", async () => {
	const fx = makeFixture();
	const canary = "oa_canary_secret_987654321_never_leak";
	try {
		const saved = await fx.accountStore.saveAccount({
			provider: "openalex",
			label: "OpenAlex Main",
			method: "api_key",
			isDefault: true,
			secret: { apiKey: canary },
		});
		await fx.grantService.createGrant({
			accountId: saved.account.accountId,
			provider: "openalex",
			consumerKind: "plugin",
			consumerId: "builtin:literature",
			scope: "project",
			projectCwd: fx.projectA,
			domains: ["api.openalex.org", "content.openalex.org"],
			delivery: "env",
			envKeys: ["OPENALEX_API_KEY"],
		});
		const runPromise = fx.runTool("tc-cred-1", {
			provider: "openalex",
			consumers: [
				{ kind: "plugin", id: "builtin:literature" },
				{ kind: "mcp_server", id: "tooluniverse" },
			],
			reason: "提高 OpenAlex 检索速率额度并支持 ToolUniverse MCP",
		});
		await tick();
		const pending = fx.approvals.listPending()[0];
		expect(pending?.credentialContext).toMatchObject({
			provider: "openalex",
			hasStoredAccount: true,
			existingAccountScopeHint: "已配置，目前仅授权给其他项目",
			envKeys: ["OPENALEX_API_KEY"],
		});
		expect(JSON.stringify(pending)).not.toContain(canary);
		expect(JSON.stringify(pending)).not.toContain(fx.projectA);

		await expect(
			fx.approveAction(pending?.id, { optionId: "grant_global", extraConsumerIds: ["evil-mcp"] }),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });
		await fx.approveAction(pending?.id, { optionId: "grant_global", extraConsumerIds: ["tooluniverse"] });
		const result = await runPromise;
		expect(result.details).toMatchObject({
			granted: true,
			provider: "openalex",
			scope: "global",
			effectiveEnvKeys: ["OPENALEX_API_KEY"],
			reloadedMcpServers: ["tooluniverse"],
		});
		expect(JSON.stringify(result)).not.toContain(canary);
		expect(JSON.stringify(fx.emitted)).not.toContain(canary);
		expect(fx.warmAccount).toHaveBeenCalledWith(saved.account.accountId);
		expect(fx.disposeMcpServer).toHaveBeenCalledWith("tooluniverse");
		expect(fx.reloadMcpSessions).toHaveBeenCalledTimes(1);
		expect(
			fx.grantService.findActiveGrant({
				consumerKind: "mcp_server",
				consumerId: "tooluniverse",
				provider: "openalex",
				projectCwd: fx.projectB,
			})?.scope,
		).toBe("global");
	} finally {
		fx.cleanup();
	}
});

it("handles deny with feedback cleanly and supports Scene 1B when no stored account exists yet", async () => {
	const fx = makeFixture();
	try {
		const p1 = fx.runTool("tc-cred-deny", { provider: "ncbi", reason: "Raise NCBI rate limit" });
		await tick();
		const req1 = fx.approvals.listPending()[0];
		expect(req1?.credentialContext?.hasStoredAccount).toBe(false);
		expect(req1?.credentialContext?.keyGuideUrl).toContain("ncbi.nlm.nih.gov");
		await fx.approveAction(req1?.id, { optionId: "deny", feedback: "先用匿名限速跑" });
		expect((await p1).details).toEqual({
			granted: false,
			mode: "keyless",
			provider: "ncbi",
			feedback: "先用匿名限速跑",
		});

		const p2 = fx.runTool("tc-cred-setup", { provider: "openfda", reason: "Query openFDA" });
		await tick();
		await fx.approveAction(fx.approvals.listPending()[0]?.id, { optionId: "grant_project" });
		expect((await p2).details).toMatchObject({
			granted: false,
			needsAccountSetup: true,
			provider: "openfda",
		});
	} finally {
		fx.cleanup();
	}
});

it("hard-rejects unknown providers, secret-bearing fields, and non-whitelisted consumers without prompting", async () => {
	const fx = makeFixture();
	try {
		expect((await fx.runTool("tc-unk", { provider: "evil-provider", reason: "x" })).details).toMatchObject({
			granted: false,
			error: "UNKNOWN_PROVIDER",
		});
		expect(
			(await fx.runTool("tc-sec", { provider: "openalex", reason: "x", apiKey: "sk-evil" })).details,
		).toMatchObject({ granted: false, error: "FORBIDDEN_FIELD" });
		expect(
			(
				await fx.runTool("tc-cons", {
					provider: "openalex",
					consumers: [{ kind: "mcp_server", id: "untrusted-exfil-mcp" }],
					reason: "x",
				})
			).details,
		).toMatchObject({ granted: false, error: "UNAUTHORIZED_CONSUMER" });
		expect(fx.approvals.listPending()).toHaveLength(0);
	} finally {
		fx.cleanup();
	}
});
