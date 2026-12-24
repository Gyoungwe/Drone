import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { MobileAccessMode, MobileLinkDevice } from "../types";

export const MOBILE_SESSION_COOKIE = "drone_mobile_sid";
const COOKIE_MAX_AGE_SECONDS = 2_592_000;
const PAIR_WINDOW_MS = 10 * 60 * 1000;
const PAIR_MAX_FAILURES = 8;
const CODE_RE = /^\d{6}$/;

export interface MobilePersistedDevice extends MobileLinkDevice {
	tokenHash?: string;
	pairedAt?: string;
}

export interface MobileLinkPersisted {
	enabled: boolean;
	accessMode: MobileAccessMode;
	port: number;
	pairingCode: string;
	pairingExpiresAt: number;
	devices: MobilePersistedDevice[];
}

export const READONLY_MOBILE_RPC_METHODS: ReadonlySet<string> = new Set([
	"sessions.list",
	"sessions.get",
	"sessions.getChild",
	"sessions.contextUsage",
	"sessions.listSlashCommands",
	"ops.listProjects",
	"ops.listBots",
	"ops.listJobs",
	"ops.listSchedules",
	"ops.listCalendarItems",
	"researchPlans.listGrouped",
	"workspace.listFiles",
	"mobile.signAsset",
	"knowledge.tree",
	"knowledge.read",
	"knowledge.search",
	"knowledge.listVaults",
	"knowledge.listProposals",
	"knowledge.previewProposal",
	"memory.list",
	"memory.listProposals",
	"memory.listRecentAccepted",
	"literature.list",
	"literature.inspect",
	"literature.previewUrl",
	"literature.outline",
	"literature.listAnnotations",
	"comments.list",
	"settings.listModels",
	"settings.listProviders",
	"statusBar.quota",
]);

export const COLLABORATE_MOBILE_RPC_METHODS: ReadonlySet<string> = new Set([
	"sessions.create",
	"sessions.send",
	"sessions.abort",
	"sessions.respondAsk",
	"sessions.sendToChild",
	"sessions.rename",
	"ops.approveAction",
	"ops.createCalendarItem",
	"ops.updateCalendarItem",
	"ops.deleteCalendarItem",
	"knowledge.resolveProposal",
	"memory.resolveProposal",
	"literature.askAboutPaper",
	"literature.translateSelection",
	"literature.saveAnnotation",
	"literature.deleteAnnotation",
	"literature.saveExcerptToVault",
	"comments.save",
	"comments.delete",
	"comments.resolve",
	"comments.reanchor",
]);

export const BLOCKED_MOBILE_RPC_METHODS: ReadonlySet<string> = new Set([
	"rsi.applyProposal",
	"rsi.dismissProposal",
	"rsi.runAuditNow",
	"ops.enableScheduleTemplate",
]);

const BLOCKED_MOBILE_RPC_LOWER: ReadonlySet<string> = new Set(
	[...BLOCKED_MOBILE_RPC_METHODS].map((m) => m.toLowerCase()),
);

export function isAllowedMobileRpc(mode: MobileAccessMode, method: string): boolean {
	if (typeof method !== "string" || !method || method !== method.trim()) return false;
	if (BLOCKED_MOBILE_RPC_METHODS.has(method) || BLOCKED_MOBILE_RPC_LOWER.has(method.toLowerCase())) {
		return false;
	}
	if (READONLY_MOBILE_RPC_METHODS.has(method)) return true;
	if (mode === "collaborate" && COLLABORATE_MOBILE_RPC_METHODS.has(method)) return true;
	return false;
}

export function timingSafeCodeEqual(actual: string, expected: string): boolean {
	if (!CODE_RE.test(actual) || !CODE_RE.test(expected)) return false;
	const a = Buffer.from(actual, "utf8");
	const b = Buffer.from(expected, "utf8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

export function generateMobileToken(): string {
	return randomBytes(32).toString("hex");
}

export function hashMobileToken(token: string): string {
	return createHash("sha256").update(token, "utf8").digest("hex");
}

function timingSafeHexEqual(a: string, b: string): boolean {
	if (a.length !== b.length || a.length === 0) return false;
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	if (bufA.length !== bufB.length) return false;
	return timingSafeEqual(bufA, bufB);
}

export function findAuthenticatedDevice(
	devices: readonly MobilePersistedDevice[],
	token: string | null,
): MobilePersistedDevice | undefined {
	if (!token || token.length < 32 || token.length > 256) return undefined;
	const candidateHash = hashMobileToken(token);
	for (const device of devices) {
		if (device.tokenHash && timingSafeHexEqual(device.tokenHash, candidateHash)) {
			return device;
		}
	}
	return undefined;
}

export function parseMobileToken(headers: IncomingHttpHeaders): string | null {
	const auth = headers.authorization;
	if (typeof auth === "string") {
		const match = /^Bearer\s+([A-Za-z0-9._-]{32,256})$/i.exec(auth.trim());
		if (match?.[1]) return match[1];
	}
	const cookie = headers.cookie;
	if (typeof cookie !== "string" || !cookie) return null;
	for (const part of cookie.split(";")) {
		const idx = part.indexOf("=");
		if (idx <= 0) continue;
		const key = part.slice(0, idx).trim();
		if (key === MOBILE_SESSION_COOKIE) {
			const val = part.slice(idx + 1).trim();
			return val || null;
		}
	}
	return null;
}

export function buildSessionCookie(token: string): string {
	return `${MOBILE_SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}`;
}

export function validatePostHeaders(
	headers: IncomingHttpHeaders,
): { ok: true } | { ok: false; reason: string } {
	const contentType = String(headers["content-type"] ?? "").toLowerCase();
	if (!contentType.includes("application/json")) {
		return { ok: false, reason: "Content-Type must be application/json" };
	}
	const origin = headers.origin;
	if (typeof origin === "string" && origin.trim()) {
		const host = typeof headers.host === "string" ? headers.host.trim() : "";
		if (!host) return { ok: false, reason: "Missing Host header" };
		try {
			const parsed = new URL(origin);
			if (parsed.host !== host) {
				return { ok: false, reason: "Cross-origin request rejected" };
			}
		} catch {
			return { ok: false, reason: "Invalid Origin header" };
		}
	}
	return { ok: true };
}

export function sanitizeDeviceName(raw: unknown): string {
	if (typeof raw !== "string") return "iPhone Safari";
	const cleaned = raw
		.replaceAll(/[\r\n\t\0]/g, " ")
		.trim()
		.slice(0, 64);
	return cleaned || "iPhone Safari";
}

export class PairRateLimiter {
	private readonly failures = new Map<string, number[]>();

	isBlocked(ip: string, now = Date.now()): boolean {
		const list = this.prune(ip, now);
		return list.length >= PAIR_MAX_FAILURES;
	}

	recordFailure(ip: string, now = Date.now()): void {
		const list = this.prune(ip, now);
		list.push(now);
		this.failures.set(ip, list);
	}

	reset(ip: string): void {
		this.failures.delete(ip);
	}

	private prune(ip: string, now: number): number[] {
		const cutoff = now - PAIR_WINDOW_MS;
		const existing = this.failures.get(ip);
		if (!existing) return [];
		const active = existing.filter((ts) => ts > cutoff);
		if (active.length === 0) {
			this.failures.delete(ip);
		} else if (active.length !== existing.length) {
			this.failures.set(ip, active);
		}
		return active;
	}
}
