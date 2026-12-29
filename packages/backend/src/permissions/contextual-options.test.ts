import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { DEFAULT_PERMISSION_CONFIG } from "@gyoungwe/drone-contracts/permissions";
import { expect, it } from "vitest";
import { PermissionAuditLog } from "../../../harness/src/permissions/audit";
import { evaluatePermissionCall } from "../../../harness/src/permissions/evaluate";
import { createWorkspacesLoader } from "../../../harness/src/permissions/workspaces";
import type { BackendServices } from "../create-backend";
import { bridgeBackendEvents } from "../nsh-host/events-bridge";
import { createOpsHandlers } from "../nsh-host/handlers/ops";
import type { DroneEvent } from "../nsh-host/types";
import { ApprovalService, projectMemoryPattern } from "../services/approvals";
import {
	buildContextualApproval,
	resolveOptionDecision,
	sanitizeApprovalFeedback,
} from "./contextual-options";

it("builds contextual options for credential_grant (existing vs missing account) and MCP read/write", () => {
	const credExisting = buildContextualApproval({
		title: "credential_grant:openalex",
		message: "Need OpenAlex quota",
		kind: "other",
		scenario: "credential_grant",
		projectName: "insect-genome",
		credentialContext: {
			provider: "openalex",
			providerDisplayName: "OpenAlex API",
			hasStoredAccount: true,
			existingAccountScopeHint: "已配置，目前仅授权给其他项目",
			targetConsumers: [
				{ kind: "plugin", id: "builtin:literature", label: "文献检索与引文核验" },
				{ kind: "mcp_server", id: "tooluniverse", label: "Harvard ToolUniverse" },
			],
			allowedDomains: ["api.openalex.org", "content.openalex.org"],
			envKeys: ["OPENALEX_API_KEY"],
		},
	});
	expect(credExisting.options.map((o) => o.effect)).toEqual([
		"grant_credential_global",
		"grant_credential_project",
		"grant_credential_with_mcp",
		"deny",
	]);
	expect(credExisting.options[0]?.recommended).toBe(true);

	const credMissing = buildContextualApproval({
		title: "credential_grant:openalex",
		message: "Configure OpenAlex",
		kind: "other",
		scenario: "credential_grant",
		credentialContext: {
			provider: "openalex",
			providerDisplayName: "OpenAlex API",
			hasStoredAccount: false,
			targetConsumers: [{ kind: "plugin", id: "builtin:literature", label: "文献检索与引文核验" }],
			allowedDomains: ["api.openalex.org"],
			envKeys: ["OPENALEX_API_KEY"],
		},
	});
	expect(credMissing.options.map((o) => o.effect)).toEqual([
		"grant_credential_global",
		"grant_credential_project",
		"deny",
	]);

	const mcpRead = buildContextualApproval({
		title: "mcp__zotero__search",
		message: "Search papers",
		kind: "other",
		mcpServer: "zotero",
		mcpTool: "search",
		mcpReadOnly: true,
	});
	expect(mcpRead.scenario).toBe("mcp_read");
	expect(mcpRead.options.map((o) => o.effect)).toEqual(["allow_once", "allow_mcp_server_readonly", "deny"]);
	expect(mcpRead.options[1]?.scopeSummary).toBe("mcp_readonly:zotero");

	const mcpWrite = buildContextualApproval({
		title: "mcp__github__create_issue",
		message: "Write issue",
		kind: "other",
		sessionOnly: true,
		mcpServer: "github",
		mcpTool: "create_issue",
		mcpReadOnly: false,
	});
	expect(mcpWrite.scenario).toBe("mcp_write");
	expect(mcpWrite.options.map((o) => o.effect)).toEqual(["allow_once", "allow_session_exact", "deny"]);
});

it("builds contextual options for bash_exec, ssh_command, bash_irreversible, protected_write, and fallback", () => {
	const bashPrefix = buildContextualApproval({
		title: "bash: python3 scripts/*",
		message: "python3 scripts/check.py",
		kind: "command",
	});
	expect(bashPrefix.options.map((o) => o.effect)).toEqual([
		"allow_once",
		"allow_session_prefix",
		"allow_project_rule",
		"deny",
	]);

	const sshRoutine = buildContextualApproval({
		title: "ssh:alice@hpc:22:routine",
		message: "Routine SSH",
		kind: "command",
		sessionOnly: true,
		sessionScope: "ssh-host-routine",
	});
	expect(sshRoutine.scenario).toBe("ssh_command");
	expect(sshRoutine.options.map((o) => o.effect)).toEqual(["allow_once", "allow_session_prefix", "deny"]);

	const irrev = buildContextualApproval({
		title: "bash: rm -rf /tmp/data",
		message: "Irreversible delete",
		kind: "command",
		irreversible: true,
	});
	expect(irrev.scenario).toBe("bash_irreversible");
	expect(irrev.explicit).toBe(true);
	expect(irrev.options.map((o) => o.effect)).toEqual(["allow_once", "deny"]);

	const prot = buildContextualApproval({
		title: "[Tainted] write: /etc/hosts",
		message: "Protected write",
		kind: "path",
		protectedWrite: true,
	});
	expect(prot.scenario).toBe("protected_write");
	expect(prot.options.map((o) => o.effect)).toEqual(["allow_once", "deny"]);

	const fallback = buildContextualApproval({ title: "custom_tool", message: "Run", kind: "other" });
	expect(fallback.scenario).toBe("other");
	expect(fallback.options.map((o) => o.effect)).toEqual([
		"allow_once",
		"allow_session_exact",
		"allow_project_rule",
		"deny",
	]);
});

it("blocks forged optionId, ignores client-supplied effects, and prevents escalating irreversible requests", () => {
	const irrev = buildContextualApproval({
		title: "bash: rm -rf /var/data",
		message: "Irreversible command",
		kind: "command",
		irreversible: true,
	});
	expect(resolveOptionDecision(irrev, { optionId: "allow_project_rule" })).toMatchObject({ ok: false });
	expect(resolveOptionDecision(irrev, { optionId: "allow_session" })).toMatchObject({ ok: false });
	expect(resolveOptionDecision(irrev, { optionId: "forged\nkey" })).toMatchObject({ ok: false });

	const forged = {
		optionId: "allow_once",
		effect: "allow_project_rule",
		scopeSummary: "bash: *",
	} as unknown as { optionId: string };
	const resolved = resolveOptionDecision(irrev, forged);
	expect(resolved).toMatchObject({
		ok: true,
		decision: { answer: "allow", wireDecision: "once", option: { id: "allow_once", effect: "allow_once" } },
	});
	if (resolved.ok) expect(resolved.decision.memoryPattern).toBeUndefined();

	const tampered = {
		...irrev,
		options: [...irrev.options, { id: "evil_always", effect: "allow_project_rule" as const, label: "Evil" }],
	};
	expect(resolveOptionDecision(tampered, { optionId: "evil_always" })).toMatchObject({ ok: false });
	expect(
		resolveOptionDecision(irrev, { optionId: "allow_once", extraConsumerIds: ["tooluniverse"] }),
	).toMatchObject({
		ok: false,
	});
	const sanitized = sanitizeApprovalFeedback("改用 PubMed\n不要用 Bearer sk-secret-token-1234567890abcdef");
	expect(sanitized).toContain("改用 PubMed");
	expect(sanitized).not.toContain("sk-secret-token-1234567890abcdef");
});

function makeEvalDeps(
	dir: string,
	project: string,
	confirm: (
		title: string,
		message: string,
		meta?: Parameters<ReturnType<ApprovalService["createGate"]>["confirm"]>[2],
	) => Promise<boolean>,
) {
	return {
		agentDir: dir,
		projectRoot: () => project,
		loadConfig: () => ({
			...DEFAULT_PERMISSION_CONFIG,
			rules: {
				...DEFAULT_PERMISSION_CONFIG.rules,
				mcp__zotero__search: "ask" as const,
				mcp__zotero__get: "ask" as const,
				mcp__zotero__delete: "ask" as const,
			},
		}),
		loadWorkspaces: createWorkspacesLoader(dir),
		audit: new PermissionAuditLog(join(dir, "audit.jsonl")),
		sessionAllowed: new Set<string>(),
		getMode: () => "default" as const,
		manualProjectEdits: () => false,
		irreversibleMode: () => "default" as const,
		confirm,
		getMcpToolMeta: (toolName: string) =>
			toolName.endsWith("__delete")
				? { serverName: "zotero", toolNameSegment: "delete", annotations: { destructiveHint: true } }
				: {
						serverName: "zotero",
						toolNameSegment: toolName.split("__")[2],
						annotations: { readOnlyHint: true },
					},
	};
}

function createHarnessApprovalFixture() {
	const dir = mkdtempSync(join(tmpdir(), "drone-ctx-approval-"));
	const project = join(dir, "proj");
	mkdirSync(join(dir, "drone"), { recursive: true });
	mkdirSync(project, { recursive: true });
	const persisted: string[] = [];
	const approvals = new ApprovalService({
		onDecision: (decision) => {
			const pat = projectMemoryPattern(decision);
			if (!pat) return;
			persisted.push(pat);
			writeFileSync(
				join(dir, "drone", "workspaces.json"),
				JSON.stringify({ projects: { [project]: { roots: [], allowed: persisted } } }),
			);
		},
	});
	const gate = approvals.createGate();
	gate.bindSession("sess-ctx-1");
	approvals.register("sess-ctx-1", gate);
	const emitted: DroneEvent[] = [];
	const detach = bridgeBackendEvents({ approvals } as unknown as Partial<BackendServices>, (e) =>
		emitted.push(e),
	);
	const ops = createOpsHandlers({
		agentDir: dir,
		defaultCwd: project,
		workspaceRoots: new Set([project]),
		backend: { approvals } as unknown as Partial<BackendServices>,
		emitEvent: (e) => emitted.push(e),
	});
	const approveAction = ops["ops.approveAction"];
	if (!approveAction) throw new Error("Missing ops.approveAction");
	const ctx = { cwd: project } as unknown as ExtensionContext;
	const evalDeps = makeEvalDeps(dir, project, (t, m, meta) => gate.confirm(t, m, meta));
	return {
		approvals,
		approveAction,
		ctx,
		evalDeps,
		persisted,
		cleanup: () => {
			detach();
			approvals.dispose();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

const tick = () => new Promise((r) => setTimeout(r, 10));

it("delivers deny-with-feedback to harness evaluatePermissionCall and blocks irreversible escalation", async () => {
	const fx = createHarnessApprovalFixture();
	try {
		const denyPromise = evaluatePermissionCall(
			{
				type: "tool_call",
				toolCallId: "tc-deny",
				toolName: "bash",
				input: { command: "rm -rf /etc/demo-x" },
			} as ToolCallEvent,
			fx.ctx,
			fx.evalDeps,
		);
		await tick();
		const pending = fx.approvals.listPending()[0];
		expect(pending?.scenario).toBe("bash_irreversible");
		expect(pending?.options?.map((o) => o.effect)).toEqual(["allow_once", "deny"]);
		await expect(fx.approveAction(pending?.id, { optionId: "allow_project_rule" })).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
		await fx.approveAction(pending?.id, { optionId: "deny", feedback: "改用 mv 移到回收站目录" });
		expect(await denyPromise).toMatchObject({
			block: true,
			reason: expect.stringContaining("改用 mv 移到回收站目录"),
		});
		expect(fx.persisted).toEqual([]);
	} finally {
		fx.cleanup();
	}
});

it("persists mcp_readonly server rule on allow_mcp_server_readonly while still gating destructive tools", async () => {
	const fx = createHarnessApprovalFixture();
	try {
		const read1 = evaluatePermissionCall(
			{
				type: "tool_call",
				toolCallId: "tc-r1",
				toolName: "mcp__zotero__search",
				input: { q: "CRISPR" },
			} as ToolCallEvent,
			fx.ctx,
			fx.evalDeps,
		);
		await tick();
		const pendingRead = fx.approvals.listPending()[0];
		expect(pendingRead?.scenario).toBe("mcp_read");
		await fx.approveAction(pendingRead?.id, { optionId: "allow_mcp_server_readonly" });
		expect(await read1).toBeUndefined();
		expect(fx.persisted).toContain("mcp_readonly:zotero");

		expect(
			await evaluatePermissionCall(
				{
					type: "tool_call",
					toolCallId: "tc-r2",
					toolName: "mcp__zotero__get",
					input: { id: "1" },
				} as ToolCallEvent,
				fx.ctx,
				fx.evalDeps,
			),
		).toBeUndefined();

		const writePromise = evaluatePermissionCall(
			{
				type: "tool_call",
				toolCallId: "tc-w1",
				toolName: "mcp__zotero__delete",
				input: { id: "1" },
			} as ToolCallEvent,
			fx.ctx,
			fx.evalDeps,
		);
		await tick();
		const pendingWrite = fx.approvals.listPending()[0];
		expect(pendingWrite?.scenario).toBe("mcp_write");
		expect(pendingWrite?.options?.some((o) => o.effect === "allow_mcp_tool_always")).toBe(false);
		await fx.approveAction(pendingWrite?.id, "deny");
		expect(await writePromise).toMatchObject({ block: true });
	} finally {
		fx.cleanup();
	}
});
