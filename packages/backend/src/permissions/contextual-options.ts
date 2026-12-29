import type {
	ApprovalScenario,
	ContextualApprovalOption,
	ContextualDecisionEffect,
	PermissionCredentialContext,
	PermissionResourceProposalContext,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import {
	canonicalMcpServerName,
	irreversibleCommand,
	type PermissionRequestKind,
	parseMcpToolName,
} from "@gyoungwe/drone-contracts/permissions";
import {
	type BuiltContextualApproval,
	buildResourceProposalOptions,
	NO_REMEMBER_SCENARIOS,
	type ResolvedContextualDecision,
	resolveOptionDecision,
	sanitizeApprovalFeedback,
} from "./contextual-decision";

export {
	type BuiltContextualApproval,
	type ResolvedContextualDecision,
	resolveOptionDecision,
	sanitizeApprovalFeedback,
};

export interface ContextualApprovalInput {
	readonly title: string;
	readonly message: string;
	readonly kind?: PermissionRequestKind;
	readonly explicit?: boolean;
	readonly sessionOnly?: boolean;
	readonly sessionScope?: "ssh-host-routine";
	readonly scenario?: ApprovalScenario;
	readonly intentSummary?: string;
	readonly allowDenyFeedback?: boolean;
	readonly credentialContext?: PermissionCredentialContext;
	readonly resourceProposalContext?: PermissionResourceProposalContext;
	readonly mcpServer?: string;
	readonly mcpTool?: string;
	readonly mcpReadOnly?: boolean;
	readonly irreversible?: boolean;
	readonly protectedWrite?: boolean;
	readonly projectName?: string;
}

function opt(
	id: string,
	effect: ContextualDecisionEffect,
	label: string,
	shortcut: string,
	tone: ContextualApprovalOption["tone"],
	description?: string,
	extra?: Pick<ContextualApprovalOption, "recommended" | "scopeSummary">,
): ContextualApprovalOption {
	return { id, effect, label, shortcut, tone, ...(description ? { description } : {}), ...extra };
}

function mcpId(input: ContextualApprovalInput): { server: string; tool: string } | undefined {
	if (input.mcpServer?.trim()) {
		return { server: input.mcpServer.trim(), tool: input.mcpTool?.trim() || input.title };
	}
	const parsed = parseMcpToolName(input.title);
	return parsed ? { server: parsed.server, tool: parsed.tool } : undefined;
}

export function resolveApprovalScenario(input: ContextualApprovalInput): ApprovalScenario {
	if (input.irreversible) return "bash_irreversible";
	if (input.protectedWrite) return "protected_write";
	if (input.scenario) return input.scenario;
	if (/^ui_customization(?::|$)/iu.test(input.title)) return "ui_customization";
	if (input.credentialContext) return "credential_grant";
	if (input.resourceProposalContext) return "resource_proposal";
	if (input.kind === "bot-definition") return "bot_definition";
	if (input.sessionScope === "ssh-host-routine" || /^ssh:/iu.test(input.title)) return "ssh_command";
	if (input.kind === "command") {
		const cmd = input.title.replace(/^bash:\s*/iu, "");
		return irreversibleCommand(cmd) || /irreversible|不可逆/iu.test(input.message)
			? "bash_irreversible"
			: "bash_exec";
	}
	if (input.kind === "path") {
		return /protected|taint|harness/iu.test(input.title) ? "protected_write" : "path_outside";
	}
	if (mcpId(input)) {
		return input.mcpReadOnly && !input.sessionOnly && !input.explicit ? "mcp_read" : "mcp_write";
	}
	return "other";
}

function buildCredentialOptions(
	ctx: PermissionCredentialContext,
	projectName?: string,
): readonly ContextualApprovalOption[] {
	const mcp = ctx.targetConsumers.filter((c) => c.kind === "mcp_server");
	const proj = projectName ? `仅授权给当前项目（${projectName}）` : "仅授权给当前项目";
	const pfx = ctx.hasStoredAccount ? "" : "保存并";
	const list: ContextualApprovalOption[] = [
		opt(
			"grant_global",
			"grant_credential_global",
			`${pfx}设为全部项目通用`,
			"1",
			"primary",
			ctx.hasStoredAccount ? "后续在其他科研项目中也可直接使用" : "密钥经本地加密保管，绝不进入对话",
			{ recommended: true, scopeSummary: `provider:${ctx.provider}:global` },
		),
		opt(
			"grant_project",
			"grant_credential_project",
			`${pfx}${proj}`,
			"2",
			"default",
			ctx.hasStoredAccount ? "仅限当前工作区内的技能与受控工具" : "密钥仅限当前项目，可随时撤销",
			{ scopeSummary: `provider:${ctx.provider}:project` },
		),
	];
	if (ctx.hasStoredAccount && mcp.length > 0) {
		const lbl = mcp.map((c) => c.label).join("、");
		const ids = mcp.map((c) => c.id).join(",");
		list.push(
			opt(
				"grant_with_mcp",
				"grant_credential_with_mcp",
				`同时授权给 ${lbl} MCP 使用`,
				"3",
				"default",
				`为 ${lbl} 独立签发受控凭据授权，可随时撤销`,
				{ scopeSummary: `provider:${ctx.provider}:mcp:${ids}` },
			),
		);
	}
	list.push(
		opt(
			"deny",
			"deny",
			ctx.hasStoredAccount ? "保持匿名不授权" : "暂不配置，保持匿名",
			"Esc",
			"destructive",
			"不注入凭据，助手将改用匿名配额或停止",
		),
	);
	return list;
}

function buildStandardOptions(
	scenario: ApprovalScenario,
	input: ContextualApprovalInput,
	explicit: boolean,
	sessionOnly: boolean,
	mcp: { server: string; tool: string } | undefined,
): readonly ContextualApprovalOption[] {
	const exec = scenario === "bash_exec" || scenario === "ssh_command" || scenario === "bash_read";
	const sshR = scenario === "ssh_command" && input.sessionScope === "ssh-host-routine";
	const pfx = !sessionOnly && !explicit && input.title.startsWith("bash: ") && input.title.endsWith("*");
	const tgt = mcp ? `${mcp.server}/${mcp.tool}` : input.title;
	const onceLbl = scenario === "mcp_write" ? "仅允许本次调用" : exec ? "仅允许本次执行" : "仅允许这一次";
	const list = [opt("allow_once", "allow_once", onceLbl, "1", "primary", undefined, { recommended: true })];
	if (!explicit) {
		const fx: ContextualDecisionEffect =
			sshR || (exec && pfx) ? "allow_session_prefix" : "allow_session_exact";
		const lbl =
			scenario === "mcp_write"
				? `本会话允许 ${tgt}`
				: sshR
					? "本会话允许此主机常规命令"
					: exec
						? "本会话允许此命令"
						: "本会话允许";
		const desc = sshR ? "仅限本会话常规远程命令，不可逆操作仍需单次确认" : "关闭会话后自动失效";
		list.push(opt("allow_session", fx, lbl, "2", "default", desc, { scopeSummary: input.title }));
	}
	if (!explicit && !sessionOnly && scenario !== "resource_proposal") {
		if (scenario === "mcp_write") {
			list.push(
				opt(
					"allow_mcp_tool_always",
					"allow_mcp_tool_always",
					`本项目始终允许 ${tgt}`,
					"3",
					"default",
					"写入当前项目白名单，可随时撤销",
					{ scopeSummary: input.title },
				),
			);
		} else if (!exec || pfx || scenario === "ssh_command") {
			const lbl = exec ? "始终允许本项目该命令前缀" : "本项目始终允许";
			list.push(
				opt(
					"allow_project_rule",
					"allow_project_rule",
					lbl,
					"3",
					"default",
					`将规则 ${input.title} 写入当前项目白名单`,
					{ scopeSummary: input.title },
				),
			);
		}
	}
	list.push(opt("deny", "deny", "拒绝并告诉助手改怎么做", "Esc", "destructive"));
	return list;
}

function buildOptions(
	scenario: ApprovalScenario,
	input: ContextualApprovalInput,
	explicit: boolean,
	sessionOnly: boolean,
): readonly ContextualApprovalOption[] {
	if (scenario === "credential_grant" && input.credentialContext) {
		return buildCredentialOptions(input.credentialContext, input.projectName);
	}
	if (scenario === "resource_proposal" && input.resourceProposalContext) {
		return buildResourceProposalOptions(input.resourceProposalContext, input.projectName);
	}
	if (NO_REMEMBER_SCENARIOS.has(scenario)) {
		const lbl =
			scenario === "bash_irreversible"
				? "仅允许这一次不可逆操作"
				: scenario === "protected_write"
					? "仅允许这一次受保护写入"
					: scenario === "ui_customization"
						? "仅允许这一次界面定制"
						: "仅允许这一次操作";
		return [
			opt("allow_once", "allow_once", lbl, "1", "warn", "高风险操作，不会记住此规则"),
			opt("deny", "deny", "拒绝并说明更安全的替代方案", "Esc", "destructive", undefined, {
				recommended: true,
			}),
		];
	}
	const mcp = mcpId(input);
	if (scenario === "mcp_read" && mcp && !explicit && !sessionOnly) {
		const scopeSummary = `mcp_readonly:${canonicalMcpServerName(mcp.server)}`;
		return [
			opt("allow_once", "allow_once", "仅允许本次查询", "1", "default"),
			opt(
				"allow_mcp_server_readonly",
				"allow_mcp_server_readonly",
				`始终允许 ${mcp.server} 的只读查询`,
				"2",
				"primary",
				"仅放行只读查询，写操作仍需单独确认",
				{ recommended: true, scopeSummary },
			),
			opt("deny", "deny", "拒绝", "Esc", "destructive", "可附带说明改用其他方式"),
		];
	}
	return buildStandardOptions(scenario, input, explicit, sessionOnly, mcp);
}

function buildIntentSummary(scenario: ApprovalScenario, input: ContextualApprovalInput): string {
	if (input.intentSummary?.trim()) return input.intentSummary.trim();
	if (scenario === "credential_grant" && input.credentialContext) {
		const { providerDisplayName: n, hasStoredAccount: has } = input.credentialContext;
		return has ? `授权使用已保存的 ${n} 凭据（不暴露密文）` : `配置并授权 ${n} 凭据（仅本地加密保管）`;
	}
	if (scenario === "resource_proposal" && input.resourceProposalContext) {
		const { proposalType, title, targetId } = input.resourceProposalContext;
		const name = title || targetId || input.title;
		if (proposalType === "install_missing") return `推荐安装并启用资源：${name}`;
		if (proposalType === "enable_existing") return `推荐启用本地已安装资源：${name}`;
		if (proposalType === "update_upstream") return `检测到上游更新：${name}`;
		if (proposalType === "dedup_archive") return `建议归档旧重复资源：${name}`;
		return `资源变更建议：${name}`;
	}
	const mcp = mcpId(input);
	if (scenario === "mcp_read" && mcp) return `通过 ${mcp.server} 执行只读查询（${mcp.tool}）`;
	if (scenario === "mcp_write" && mcp) return `调用外部 MCP 工具 ${mcp.server}/${mcp.tool}`;
	if (scenario === "bash_irreversible") return `执行高风险不可逆命令：${input.title}`;
	if (scenario === "protected_write") return `修改受保护路径：${input.title}`;
	if (scenario === "ui_customization") return `应用声明式界面定制：${input.title}`;
	if (scenario === "ssh_command") return `在远端主机执行命令：${input.title}`;
	return scenario === "bash_exec" ? `在当前项目执行命令：${input.title}` : `请求执行：${input.title}`;
}

export function buildContextualApproval(input: ContextualApprovalInput): BuiltContextualApproval {
	const scenario = resolveApprovalScenario(input);
	const force =
		NO_REMEMBER_SCENARIOS.has(scenario) ||
		scenario === "credential_grant" ||
		scenario === "resource_proposal";
	const explicit = input.explicit === true || force;
	const sessionOnly = input.sessionOnly === true || force;
	return {
		scenario,
		intentSummary: buildIntentSummary(scenario, input),
		options: buildOptions(scenario, input, explicit, sessionOnly),
		allowDenyFeedback: input.allowDenyFeedback !== false,
		explicit,
		sessionOnly,
		title: input.title,
		...(input.credentialContext ? { credentialContext: input.credentialContext } : {}),
		...(input.resourceProposalContext ? { resourceProposalContext: input.resourceProposalContext } : {}),
	};
}
