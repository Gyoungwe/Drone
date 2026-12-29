import type { PermissionAnswer } from "@drone/shared";
import { CONTROL_CHAR_RE, hasControlChar, redactSecrets } from "@gyoungwe/drone-contracts";
import type {
	ApprovalScenario,
	ApproveActionOptionPayload,
	ContextualApprovalOption,
	ContextualDecisionEffect,
	PermissionCredentialContext,
	PermissionDecision,
	PermissionResourceProposalContext,
} from "@gyoungwe/drone-contracts/nsh-protocol";

export interface BuiltContextualApproval {
	readonly scenario: ApprovalScenario;
	readonly intentSummary: string;
	readonly options: readonly ContextualApprovalOption[];
	readonly allowDenyFeedback: boolean;
	readonly explicit: boolean;
	readonly sessionOnly: boolean;
	readonly title: string;
	readonly credentialContext?: PermissionCredentialContext;
	readonly resourceProposalContext?: PermissionResourceProposalContext;
}

export interface ResolvedContextualDecision {
	readonly option: ContextualApprovalOption;
	readonly answer: PermissionAnswer;
	readonly wireDecision: PermissionDecision;
	readonly allowed: boolean;
	readonly memoryPattern?: string;
	readonly feedback?: string;
	readonly extraConsumerIds?: readonly string[];
}

export const NO_REMEMBER_SCENARIOS = new Set<ApprovalScenario>([
	"bash_irreversible",
	"protected_write",
	"bot_definition",
	"ui_customization",
]);

const CONTROL_STRIP_RE = new RegExp(CONTROL_CHAR_RE.source, "gu");
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI CSI/OSC escape stripping
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/gu;
const MAX_RAW_FEEDBACK_LEN = 2000;
const MAX_EXTRA_CONSUMERS = 32;
const PERSISTENT_EFFECTS = new Set<ContextualDecisionEffect>([
	"allow_project_rule",
	"allow_mcp_server_readonly",
	"allow_mcp_tool_always",
]);
const SESSION_EFFECTS = new Set<ContextualDecisionEffect>(["allow_session_exact", "allow_session_prefix"]);
const CREDENTIAL_EFFECTS = new Set<ContextualDecisionEffect>([
	"grant_credential_project",
	"grant_credential_global",
	"grant_credential_with_mcp",
]);
const RESOURCE_EFFECTS = new Set<ContextualDecisionEffect>([
	"resource_install_global",
	"resource_install_project",
	"resource_enable_project",
	"resource_enable_global",
	"resource_update",
	"resource_dedup_archive",
	"resource_dismiss_session",
]);
const VALID_EFFECTS = new Set<ContextualDecisionEffect>([
	"deny",
	"allow_once",
	...SESSION_EFFECTS,
	...PERSISTENT_EFFECTS,
	...CREDENTIAL_EFFECTS,
	...RESOURCE_EFFECTS,
]);

function mkResourceOpt(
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

function buildInstallOptions(
	tid: string | undefined,
	projectName?: string,
): readonly ContextualApprovalOption[] {
	const sc = (sfx: string) => (tid ? { scopeSummary: `${tid}:${sfx}` } : {});
	const proj = projectName ? `仅当前项目启用（${projectName}）` : "仅当前项目启用";
	return [
		mkResourceOpt(
			"install_global",
			"resource_install_global",
			"立即下载并启用（推荐）",
			"1",
			"primary",
			"全局安装并热重载，当前及后续科研项目立即可用",
			{ recommended: true, ...sc("global") },
		),
		mkResourceOpt(
			"install_project",
			"resource_install_project",
			proj,
			"2",
			"default",
			"仅安装到当前受信任项目，不影响全局环境",
			sc("project"),
		),
		mkResourceOpt(
			"dismiss",
			"resource_dismiss_session",
			"暂不需要",
			"Esc",
			"destructive",
			"本会话内不再重复推荐此资源",
		),
	];
}

function buildEnableOptions(
	tid: string | undefined,
	projectName?: string,
	currentlyDisabledGlobally?: boolean,
): readonly ContextualApprovalOption[] {
	const sc = (sfx: string) => (tid ? { scopeSummary: `${tid}:${sfx}` } : {});
	const dismissOpt = mkResourceOpt(
		"dismiss",
		"resource_dismiss_session",
		"暂不需要",
		"Esc",
		"destructive",
		"本会话内不再重复提示此资源",
	);
	if (currentlyDisabledGlobally) {
		return [
			mkResourceOpt(
				"enable_global",
				"resource_enable_global",
				"全局启用并立即生效（推荐）",
				"1",
				"primary",
				"该资源当前处于全局停用状态，全局启用后立即热重载并在当前项目生效",
				{ recommended: true, ...sc("global") },
			),
			dismissOpt,
		];
	}
	const proj = projectName ? `立即在当前项目启用（${projectName}）` : "立即在当前项目启用（推荐）";
	return [
		mkResourceOpt(
			"enable_project",
			"resource_enable_project",
			proj,
			"1",
			"primary",
			"启用本地已安装资源并立即热重载",
			{ recommended: true, ...sc("project") },
		),
		mkResourceOpt(
			"enable_global",
			"resource_enable_global",
			"全局启用",
			"2",
			"default",
			"在全部项目中保持启用",
			sc("global"),
		),
		dismissOpt,
	];
}

export function buildResourceProposalOptions(
	ctx: PermissionResourceProposalContext,
	projectName?: string,
): readonly ContextualApprovalOption[] {
	const tid = ctx.targetId;
	const sc = tid ? { scopeSummary: tid } : {};
	if (ctx.proposalType === "install_missing") return buildInstallOptions(tid, projectName);
	if (ctx.proposalType === "enable_existing") {
		const disabledGlobally =
			ctx.currentlyDisabledGlobally === true || ctx.metadata?.currentlyDisabledGlobally === "true";
		return buildEnableOptions(tid, projectName, disabledGlobally);
	}
	if (ctx.proposalType === "update_upstream") {
		const desc = ctx.diffSummary || "原子升级至最新上游提交并立即热重载（含域名漂移保护）";
		return [
			mkResourceOpt("update_now", "resource_update", "查看更新摘要并一键升级（推荐）", "1", "primary", desc, {
				recommended: true,
				...sc,
			}),
			mkResourceOpt(
				"dismiss",
				"resource_dismiss_session",
				"保持当前版本",
				"Esc",
				"destructive",
				"本会话内不再提示此更新",
			),
		];
	}
	if (ctx.proposalType === "dedup_archive") {
		return [
			mkResourceOpt(
				"dedup_archive",
				"resource_dedup_archive",
				"保留权威新版并归档旧重复项",
				"1",
				"primary",
				"移动至归档目录，随时可一键无损恢复",
				{ recommended: true, ...sc },
			),
			mkResourceOpt(
				"dismiss",
				"resource_dismiss_session",
				"暂不清理",
				"Esc",
				"destructive",
				"保持现有目录不变，本会话内不再提示",
			),
		];
	}
	return [
		mkResourceOpt("allow_once", "allow_once", "仅允许这一次", "1", "primary", undefined, {
			recommended: true,
		}),
		mkResourceOpt("dismiss", "resource_dismiss_session", "暂不需要", "Esc", "destructive"),
	];
}

export function sanitizeApprovalFeedback(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const text = raw
		.slice(0, 4096)
		.replaceAll(ANSI_ESCAPE_RE, "")
		.replaceAll(/[\r\n\t]+/gu, " ")
		.replaceAll(CONTROL_STRIP_RE, "")
		.trim();
	const cleaned = redactSecrets(text, undefined, "[redacted]", { highEntropy: false }).slice(0, 500).trim();
	return cleaned || undefined;
}

function mapEffect(
	option: ContextualApprovalOption,
	title: string,
): Omit<ResolvedContextualDecision, "option" | "feedback" | "extraConsumerIds"> {
	switch (option.effect) {
		case "deny":
		case "resource_dismiss_session":
			return { answer: "deny", wireDecision: "deny", allowed: false };
		case "allow_once":
		case "grant_credential_project":
		case "resource_install_global":
		case "resource_install_project":
		case "resource_enable_project":
		case "resource_enable_global":
		case "resource_update":
		case "resource_dedup_archive":
			return { answer: "allow", wireDecision: "once", allowed: true };
		case "allow_session_exact":
		case "allow_session_prefix":
			return { answer: "allowSession", wireDecision: "session", allowed: true };
		case "allow_project_rule":
		case "allow_mcp_tool_always":
			return { answer: "allowAlways", wireDecision: "always", allowed: true, memoryPattern: title };
		case "allow_mcp_server_readonly":
			return {
				answer: "allowAlways",
				wireDecision: "always",
				allowed: true,
				memoryPattern: option.scopeSummary,
			};
		case "grant_credential_global":
		case "grant_credential_with_mcp":
			return { answer: "allowAlways", wireDecision: "always", allowed: true };
	}
}

function validateExtraConsumers(
	record: BuiltContextualApproval,
	raw: unknown,
): { readonly ok: true; readonly ids?: readonly string[] } | { readonly ok: false; readonly error: string } {
	if (raw === undefined) return { ok: true };
	if (
		record.scenario !== "credential_grant" ||
		!record.credentialContext ||
		!Array.isArray(raw) ||
		raw.length > MAX_EXTRA_CONSUMERS
	) {
		return { ok: false, error: "Invalid extraConsumerIds" };
	}
	const allowed = new Set(record.credentialContext.targetConsumers.map((c) => c.id));
	const validated: string[] = [];
	for (const id of raw) {
		if (typeof id !== "string" || !id || id.length > 128 || hasControlChar(id) || !allowed.has(id)) {
			return { ok: false, error: `Unauthorized extraConsumerId: ${String(id)}` };
		}
		if (!validated.includes(id)) validated.push(id);
	}
	return { ok: true, ids: validated };
}

function validateFeedback(
	raw: unknown,
): { readonly ok: true; readonly feedback?: string } | { readonly ok: false; readonly error: string } {
	if (raw === undefined) return { ok: true };
	if (
		typeof raw !== "string" ||
		raw.length > MAX_RAW_FEEDBACK_LEN ||
		hasControlChar(raw, { allowTabNewline: true })
	) {
		return { ok: false, error: "Invalid approval feedback" };
	}
	return { ok: true, feedback: sanitizeApprovalFeedback(raw) };
}

/** Server-authoritative option verification; ignores client effects and blocks persistence escalation. */
export function resolveOptionDecision(
	record: BuiltContextualApproval,
	payload: ApproveActionOptionPayload,
):
	| { readonly ok: true; readonly decision: ResolvedContextualDecision }
	| { readonly ok: false; readonly error: string } {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		return { ok: false, error: "Invalid approval payload" };
	}
	const rawOptionId = typeof payload.optionId === "string" ? payload.optionId : "";
	const optionId = rawOptionId.trim();
	if (!optionId || rawOptionId.length > 128 || hasControlChar(rawOptionId)) {
		return { ok: false, error: "Invalid approval optionId" };
	}
	const option = record.options.find((item) => item.id === optionId);
	if (!option) return { ok: false, error: `Unknown approval optionId: ${optionId}` };
	if (typeof option.effect !== "string" || !VALID_EFFECTS.has(option.effect)) {
		return { ok: false, error: `Invalid approval option effect for "${optionId}"` };
	}
	if (
		NO_REMEMBER_SCENARIOS.has(record.scenario) &&
		option.effect !== "allow_once" &&
		option.effect !== "deny"
	) {
		return { ok: false, error: `Option "${optionId}" is not allowed for ${record.scenario}` };
	}
	if (
		PERSISTENT_EFFECTS.has(option.effect) &&
		(record.sessionOnly ||
			record.explicit ||
			record.scenario === "resource_proposal" ||
			NO_REMEMBER_SCENARIOS.has(record.scenario))
	) {
		return { ok: false, error: `Option "${optionId}" cannot escalate to a persistent rule` };
	}
	if (
		SESSION_EFFECTS.has(option.effect) &&
		(record.explicit || record.scenario === "resource_proposal" || NO_REMEMBER_SCENARIOS.has(record.scenario))
	) {
		return { ok: false, error: `Option "${optionId}" cannot be remembered for this request` };
	}
	if (CREDENTIAL_EFFECTS.has(option.effect) && record.scenario !== "credential_grant") {
		return { ok: false, error: `Credential effect "${option.effect}" is not valid for this request` };
	}
	if (RESOURCE_EFFECTS.has(option.effect) && record.scenario !== "resource_proposal") {
		return { ok: false, error: `Resource effect "${option.effect}" is not valid for this request` };
	}
	const consumers = validateExtraConsumers(record, payload.extraConsumerIds);
	if (!consumers.ok) return consumers;
	const fb = validateFeedback(payload.feedback);
	if (!fb.ok) return fb;
	return {
		ok: true,
		decision: {
			option,
			...mapEffect(option, record.title),
			...(fb.feedback ? { feedback: fb.feedback } : {}),
			...(consumers.ids ? { extraConsumerIds: consumers.ids } : {}),
		},
	};
}
