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
const BIDI_OR_FORMAT_GLOBAL_RE = /\p{Cf}/gu;
const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_DEEP_DEPTH = 8;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function hasOwnProtoKey(obj: Record<string, unknown>): boolean {
	return (
		Object.hasOwn(obj, "__proto__") || Object.hasOwn(obj, "constructor") || Object.hasOwn(obj, "prototype")
	);
}

function hasUnsafeControlOrFormat(value: unknown, allowTabNewline = false): boolean {
	return (
		typeof value === "string" &&
		(hasControlChar(value, allowTabNewline ? { allowTabNewline: true } : { includeLineSeparators: true }) ||
			BIDI_OR_FORMAT_RE.test(value))
	);
}

function hasUnsafeDeepValue(value: unknown, depth = 0, seen = new Set<object>()): boolean {
	if (typeof value === "string") return hasUnsafeControlOrFormat(value);
	if (value === null || typeof value !== "object") return false;
	if (depth > MAX_DEEP_DEPTH || seen.has(value)) return true;
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			return value.some((item) => hasUnsafeDeepValue(item, depth + 1, seen));
		}
		const rec = value as Record<string, unknown>;
		if (hasOwnProtoKey(rec)) return true;
		for (const key of Object.keys(rec)) {
			if (PROTO_KEYS.has(key.toLowerCase()) || hasUnsafeControlOrFormat(key)) return true;
			if (hasUnsafeDeepValue(rec[key], depth + 1, seen)) return true;
		}
		return false;
	} finally {
		seen.delete(value);
	}
}

/** Strips Unicode BiDi / format control characters from permission bridge strings. */
export function sanitizePermissionString(value: string): string {
	return value.replaceAll(BIDI_OR_FORMAT_GLOBAL_RE, "");
}

/** Deep-clones structured permission payloads, dropping prototype-pollution keys and stripping BiDi format chars. */
export function sanitizePermissionValue<T>(value: T, depth = 0, seen = new Set<object>()): T {
	if (typeof value === "string") return sanitizePermissionString(value) as T;
	if (value === null || typeof value !== "object") return value;
	if (depth > MAX_DEEP_DEPTH || seen.has(value)) return (Array.isArray(value) ? [] : {}) as T;
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			return value.map((item) => sanitizePermissionValue(item, depth + 1, seen)) as T;
		}
		const rec = value as Record<string, unknown>;
		const clean: Record<string, unknown> = {};
		for (const key of Object.keys(rec)) {
			if (PROTO_KEYS.has(key.toLowerCase())) continue;
			const cleanKey = sanitizePermissionString(key);
			if (!cleanKey || PROTO_KEYS.has(cleanKey.toLowerCase())) continue;
			Object.defineProperty(clean, cleanKey, {
				value: sanitizePermissionValue(rec[key], depth + 1, seen),
				enumerable: true,
				configurable: true,
				writable: true,
			});
		}
		return clean as T;
	} finally {
		seen.delete(value);
	}
}

function hasUnsafeOption(opt: unknown, allowedEffects: ReadonlySet<string>): boolean {
	if (!isPlainRecord(opt) || hasOwnProtoKey(opt) || typeof opt.effect !== "string") return true;
	if (hasUnsafeDeepValue(opt)) return true;
	if (typeof opt.id === "string" && PROPOSAL_ESCALATED_OPT_ID_RE.test(opt.id)) return true;
	if (opt.effect === "deny" || opt.effect === "resource_dismiss_session") return false;
	return !allowedEffects.has(opt.effect);
}

/** Fail-closed risk grading for `resource_proposal` requests (mirrors frontend defense-in-depth). */
export function resolveResourceProposalRisk(req: SharedPermissionRequest): PermissionRequest["risk"] {
	const ctx = req.resourceProposalContext;
	if (req.kind !== "other" || !isPlainRecord(req) || !isPlainRecord(ctx)) return "high";
	if (hasOwnProtoKey(req as unknown as Record<string, unknown>) || hasOwnProtoKey(ctx)) return "high";
	if (
		hasUnsafeControlOrFormat(req.title) ||
		hasUnsafeControlOrFormat(req.message, true) ||
		hasUnsafeControlOrFormat(req.intentSummary)
	) {
		return "high";
	}
	if (ctx.metadata !== undefined && (!isPlainRecord(ctx.metadata) || hasOwnProtoKey(ctx.metadata))) {
		return "high";
	}
	if (hasUnsafeDeepValue(ctx)) return "high";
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
