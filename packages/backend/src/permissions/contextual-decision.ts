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
]);

const CONTROL_STRIP_RE = new RegExp(CONTROL_CHAR_RE.source, "gu");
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

export function sanitizeApprovalFeedback(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const text = raw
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
			return { answer: "deny", wireDecision: "deny", allowed: false };
		case "allow_once":
		case "grant_credential_project":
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

/** Server-authoritative option verification; ignores client effects and blocks persistence escalation. */
export function resolveOptionDecision(
	record: BuiltContextualApproval,
	payload: ApproveActionOptionPayload,
):
	| { readonly ok: true; readonly decision: ResolvedContextualDecision }
	| { readonly ok: false; readonly error: string } {
	const optionId = typeof payload.optionId === "string" ? payload.optionId.trim() : "";
	if (!optionId || optionId.length > 128 || hasControlChar(optionId)) {
		return { ok: false, error: "Invalid approval optionId" };
	}
	const option = record.options.find((item) => item.id === optionId);
	if (!option) return { ok: false, error: `Unknown approval optionId: ${optionId}` };
	if (
		PERSISTENT_EFFECTS.has(option.effect) &&
		(record.sessionOnly || record.explicit || NO_REMEMBER_SCENARIOS.has(record.scenario))
	) {
		return { ok: false, error: `Option "${optionId}" cannot escalate to a persistent rule` };
	}
	if (SESSION_EFFECTS.has(option.effect) && (record.explicit || NO_REMEMBER_SCENARIOS.has(record.scenario))) {
		return { ok: false, error: `Option "${optionId}" cannot be remembered for this request` };
	}
	if (CREDENTIAL_EFFECTS.has(option.effect) && record.scenario !== "credential_grant") {
		return { ok: false, error: `Credential effect "${option.effect}" is not valid for this request` };
	}
	let extraConsumerIds: readonly string[] | undefined;
	if (payload.extraConsumerIds !== undefined) {
		if (
			record.scenario !== "credential_grant" ||
			!record.credentialContext ||
			!Array.isArray(payload.extraConsumerIds)
		) {
			return { ok: false, error: "Invalid extraConsumerIds" };
		}
		const allowed = new Set(record.credentialContext.targetConsumers.map((c) => c.id));
		const validated: string[] = [];
		for (const id of payload.extraConsumerIds) {
			if (typeof id !== "string" || !allowed.has(id)) {
				return { ok: false, error: `Unauthorized extraConsumerId: ${String(id)}` };
			}
			if (!validated.includes(id)) validated.push(id);
		}
		extraConsumerIds = validated;
	}
	const feedback = sanitizeApprovalFeedback(payload.feedback);
	return {
		ok: true,
		decision: {
			option,
			...mapEffect(option, record.title),
			...(feedback ? { feedback } : {}),
			...(extraConsumerIds ? { extraConsumerIds } : {}),
		},
	};
}
