import { archiveRedundant, listArchives, restoreArchive } from "../../plugins/redundancy-archive";
import { auditRedundancy } from "../../plugins/redundancy-auditor";
import { sanitizeMcpReloadReceipt, sanitizeReceiptErrorText } from "../../plugins/resource-proposal-apply";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import { isPrototypeKey } from "./settings-guards";

function assertPlainRecord(raw: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
	const proto = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.getPrototypeOf(raw) : false;
	if (proto !== Object.prototype && proto !== null)
		throw new NshHostError("INVALID_ARGS", "Expected plain object");
	const allowed = new Set(allowedKeys);
	for (const k of Object.keys(raw as Record<string, unknown>))
		if (isPrototypeKey(k) || !allowed.has(k)) throw new NshHostError("INVALID_ARGS", `Unexpected key: ${k}`);
	return raw as Record<string, unknown>;
}

function parseIdList(raw: unknown, req: boolean): readonly string[] | undefined {
	if (raw === undefined && !req) return undefined;
	if (!Array.isArray(raw) || !raw.length || raw.some((v) => typeof v !== "string" || !v.trim()))
		throw new NshHostError("INVALID_ARGS", "itemIds must be a non-empty string array");
	return raw.map((v: string) => v.trim());
}

function parseOptCwd(raw: unknown): string | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "string" || !raw.trim())
		throw new NshHostError("INVALID_ARGS", "cwd must be a non-empty string");
	return raw.trim();
}

export function createRedundancyHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const reload = async () => {
		const fn = ctx.backend.sessions?.reloadMcpSessions;
		if (!fn) return {};
		try {
			const rawReceipt = await fn();
			const reloadReceipt = rawReceipt ? sanitizeMcpReloadReceipt(rawReceipt) : undefined;
			const raw = reloadReceipt?.failed.map((f) => `${f.sessionId}: ${f.error}`).join("; ");
			const reloadError = raw ? sanitizeReceiptErrorText(raw) || "Session reload failed" : undefined;
			return { ...(reloadReceipt ? { reloadReceipt } : {}), ...(reloadError ? { reloadError } : {}) };
		} catch (e) {
			return { reloadError: sanitizeReceiptErrorText(e) || "Reload failed" };
		}
	};
	return {
		"skills.auditRedundancy": async (p?: unknown) => {
			const cwd = p !== undefined ? parseOptCwd(assertPlainRecord(p, ["cwd"]).cwd) : undefined;
			return {
				...auditRedundancy(ctx.agentDir, cwd ? { cwd } : {}),
				archives: await listArchives(ctx.agentDir),
			};
		},
		"skills.archiveRedundant": async (p?: unknown) => {
			const rec = assertPlainRecord(p, ["itemIds", "cwd"]);
			const cwd = parseOptCwd(rec.cwd);
			const res = await archiveRedundant(
				ctx.agentDir,
				parseIdList(rec.itemIds, true) ?? [],
				cwd ? { cwd } : undefined,
			);
			return { ...res, ...(await reload()) };
		},
		"skills.restoreArchive": async (p?: unknown) => {
			const rec = assertPlainRecord(p, ["archiveId", "itemIds"]);
			if (typeof rec.archiveId !== "string" || !rec.archiveId.trim())
				throw new NshHostError("INVALID_ARGS", "archiveId required");
			const res = await restoreArchive(ctx.agentDir, rec.archiveId.trim(), parseIdList(rec.itemIds, false));
			const reloadExtra = res.restored.length > 0 ? await reload() : {};
			return {
				...res,
				...(res.cleanupError ? { cleanupError: sanitizeReceiptErrorText(res.cleanupError) } : {}),
				...reloadExtra,
			};
		},
	};
}
