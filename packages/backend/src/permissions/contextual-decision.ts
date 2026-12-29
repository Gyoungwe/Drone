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
	if (
		PERSISTENT_EFFECTS.has(option.effect) &&
		(record.sessionOnly ||
			record.explicit ||
			record.scenario === "resource_proposal" ||
			NO_REMEMBER_SCENARIOS.has(record.scenario))
	) {
		return { ok: false, error: `Option "${optionId}" cannot escalate to a persistent rule` };
	}
	if (SESSION_EFFECTS.has(option.effect) && (record.explicit || NO_REMEMBER_SCENARIOS.has(record.scenario))) {
		return { ok: false, error: `Option "${optionId}" cannot be remembered for this request` };
	}
	if (CREDENTIAL_EFFECTS.has(option.effect) && record.scenario !== "credential_grant") {
		return { ok: false, error: `Credential effect "${option.effect}" is not valid for this request` };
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
