import type { PermissionRequest as SharedPermissionRequest } from "@drone/shared";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import type { PermissionRequest } from "./types";

const PROPOSAL_PREFIX_BY_TYPE: Readonly<Record<string, RegExp>> = {
	install_missing: /^(?:pack:builtin:|skill:|mcp:biocontext:|local_ag:).+$/iu,
	enable_existing: /^(?:pack:builtin:|mcp:biocontext:).+$/iu,
	update_upstream: /^update:.+$/iu,
	dedup_archive: /^dedup:.+$/iu,
};
const PROPOSAL_EFFECTS_BY_TYPE: Readonly<Record<string, ReadonlySet<string>>> = {
	install_missing: new Set(["resource_install_global", "resource_install_project"]),
	enable_existing: new Set(["resource_enable_project", "resource_enable_global"]),
	update_upstream: new Set(["resource_update"]),
	dedup_archive: new Set(["resource_dedup_archive"]),
};
const PROPOSAL_SAFE_TARGET_RE = /^[A-Za-z0-9._:/-]+$/u;
const PROPOSAL_UNSAFE_TARGET_RE =
	/(?:https?:\/\/|git\+|ssh:\/\/|ftp:\/\/|file:\/\/|javascript:|data:|%|\.\.|\\|(?:^|:)(?:protected|symlink):|augmented-nature|__proto__|constructor|prototype)/iu;
const PROPOSAL_UNSAFE_BADGE_RE =
	/\b(?:blocked|failed|untrusted|rejected|denied|unsafe|malicious|high[- ]?risk|unverified)\b|拦截|未通过|不安全|高危|拒绝|未验证/iu;
const PROPOSAL_ESCALATED_OPT_ID_RE = /(?:allow_?always|allow_?session|allow_?project|remember|persist)/iu;
const BIDI_OR_FORMAT_RE = /\p{Cf}/u;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function hasOwnProtoKey(obj: Record<string, unknown>): boolean {
	return (
		Object.hasOwn(obj, "__proto__") || Object.hasOwn(obj, "constructor") || Object.hasOwn(obj, "prototype")
	);
}

function hasUnsafeControlOrFormat(value: unknown): boolean {
	return (
		typeof value === "string" &&
		(hasControlChar(value, { includeLineSeparators: true }) || BIDI_OR_FORMAT_RE.test(value))
	);
}

function hasUnsafeOption(opt: unknown, allowedEffects: ReadonlySet<string>): boolean {
	if (!isPlainRecord(opt) || hasOwnProtoKey(opt) || typeof opt.effect !== "string") return true;
	if (hasUnsafeControlOrFormat(opt.id) || hasUnsafeControlOrFormat(opt.label)) return true;
	if (hasUnsafeControlOrFormat(opt.description) || hasUnsafeControlOrFormat(opt.effect)) return true;
	if (typeof opt.id === "string" && PROPOSAL_ESCALATED_OPT_ID_RE.test(opt.id)) return true;
	if (opt.effect === "deny" || opt.effect === "resource_dismiss_session") return false;
	return !allowedEffects.has(opt.effect);
}

/** Fail-closed risk grading for `resource_proposal` requests (mirrors frontend defense-in-depth). */
export function resolveResourceProposalRisk(req: SharedPermissionRequest): PermissionRequest["risk"] {
	const ctx = req.resourceProposalContext;
	if (req.kind !== "other" || !isPlainRecord(req) || !isPlainRecord(ctx)) return "high";
	if (hasOwnProtoKey(req as unknown as Record<string, unknown>) || hasOwnProtoKey(ctx)) return "high";
	if (ctx.metadata !== undefined && (!isPlainRecord(ctx.metadata) || hasOwnProtoKey(ctx.metadata))) {
		return "high";
	}
	if (
		hasUnsafeControlOrFormat(ctx.proposalType) ||
		hasUnsafeControlOrFormat(ctx.targetId) ||
		hasUnsafeControlOrFormat(ctx.title) ||
		hasUnsafeControlOrFormat(ctx.sourceRepo) ||
		hasUnsafeControlOrFormat(ctx.securityBadge)
	) {
		return "high";
	}
	const pType = typeof ctx.proposalType === "string" ? ctx.proposalType : "";
	const targetId = typeof ctx.targetId === "string" ? ctx.targetId.trim() : "";
	const prefixRe = Object.hasOwn(PROPOSAL_PREFIX_BY_TYPE, pType) ? PROPOSAL_PREFIX_BY_TYPE[pType] : undefined;
	const allowedEffects = Object.hasOwn(PROPOSAL_EFFECTS_BY_TYPE, pType)
		? PROPOSAL_EFFECTS_BY_TYPE[pType]
		: undefined;
	if (!prefixRe || !allowedEffects) return "high";
	const badSeg = targetId.split(/[:/]/u).some((s) => !s || s === "." || s.startsWith("-"));
	if (
		!targetId ||
		targetId.length > 200 ||
		badSeg ||
		!PROPOSAL_SAFE_TARGET_RE.test(targetId) ||
		PROPOSAL_UNSAFE_TARGET_RE.test(targetId) ||
		!prefixRe.test(targetId)
	) {
		return "high";
	}
	const badge = typeof ctx.securityBadge === "string" ? ctx.securityBadge.trim() : "";
	if (!badge || PROPOSAL_UNSAFE_BADGE_RE.test(badge)) return "high";
	if (req.options !== undefined) {
		if (!Array.isArray(req.options)) return "high";
		for (const opt of req.options) {
			if (hasUnsafeOption(opt, allowedEffects)) return "high";
		}
	}
	if (
		pType === "enable_existing" ||
		pType === "dedup_archive" ||
		/^pack:builtin:|^local_ag:/iu.test(targetId)
	) {
		return "low";
	}
	return "medium";
}
