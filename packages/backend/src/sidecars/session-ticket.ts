import { randomBytes, timingSafeEqual } from "node:crypto";

export const MAX_BOOTSTRAP_TICKET_TTL_MS = 30_000;
export const DEFAULT_SESSION_TTL_MS = 4 * 60 * 60 * 1000;
const INSTANCE_ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/u;
const HEX_TOKEN_PATTERN = /^[0-9a-f]{64}$/u;

export interface BootstrapTicketPayload {
	readonly instanceId: string;
	readonly ticket: string;
	readonly csrfToken: string;
	readonly expiresAt: number;
}

export interface SidecarSessionRecord {
	readonly sessionId: string;
	readonly csrfToken: string;
	readonly cookieName: string;
	readonly createdAt: number;
	readonly expiresAt: number;
}

export interface RedeemedSessionResult {
	readonly session: SidecarSessionRecord;
	readonly setCookieHeader: string;
}

interface PendingBootstrapTicket {
	readonly ticketBytes: Buffer;
	readonly csrfBytes: Buffer;
	readonly csrfToken: string;
	readonly expiresAt: number;
}

export function generateOpaqueInstanceId(): string {
	return randomBytes(16).toString("hex");
}

export function assertValidInstanceId(instanceId: string): string {
	if (!INSTANCE_ID_PATTERN.test(instanceId)) {
		throw new Error(`Invalid sidecar instanceId: ${instanceId}`);
	}
	return instanceId;
}

export function instanceCookieName(instanceId: string): string {
	return `drone_${assertValidInstanceId(instanceId)}`;
}

export function formatSetCookieHeader(cookieName: string, sessionId: string): string {
	return `${cookieName}=${sessionId}; HttpOnly; SameSite=Strict; Path=/`;
}

/**
 * Decode fixed-length 256-bit hex tokens and compare in constant time.
 * Rejects malformed or mismatched lengths before calling timingSafeEqual.
 */
export function timingSafeEqualHex256(provided: string | undefined, expectedBytes: Buffer): boolean {
	if (!provided || !HEX_TOKEN_PATTERN.test(provided)) return false;
	const decoded = Buffer.from(provided, "hex");
	if (decoded.length !== expectedBytes.length) return false;
	return timingSafeEqual(decoded, expectedBytes);
}

/**
 * Constant-time UTF-8 comparison with length check.
 */
export function timingSafeEqualUtf8(provided: string | undefined, expected: string): boolean {
	if (typeof provided !== "string") return false;
	const a = Buffer.from(provided, "utf8");
	const b = Buffer.from(expected, "utf8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

/**
 * Extract ONLY the cookie belonging to this exact sidecar instance (`drone_<opaqueInstanceId>`).
 * Any other `drone_*` cookies (e.g. from Windows WebView2 InPrivate shared cookie store) are ignored.
 */
export function parseInstanceCookie(
	cookieHeader: string | undefined,
	expectedCookieName: string,
): string | null {
	if (!cookieHeader) return null;
	const pairs = cookieHeader.split(";");
	let matched: string | null = null;
	for (const rawPair of pairs) {
		const eqIdx = rawPair.indexOf("=");
		if (eqIdx <= 0) continue;
		const name = rawPair.slice(0, eqIdx).trim();
		if (name !== expectedCookieName) continue;
		const value = rawPair.slice(eqIdx + 1).trim();
		if (matched !== null) {
			// Ambiguous duplicate cookie for the same instance name is rejected.
			return null;
		}
		matched = value;
	}
	return matched;
}

export class SessionTicketStore {
	readonly instanceId: string;
	readonly cookieName: string;
	private readonly now: () => number;
	private readonly sessionTtlMs: number;
	private readonly tickets = new Map<string, PendingBootstrapTicket>();
	private readonly sessions = new Map<
		string,
		{ record: SidecarSessionRecord; sessionBytes: Buffer; csrfBytes: Buffer }
	>();

	constructor(options: { instanceId: string; sessionTtlMs?: number; now?: () => number }) {
		this.instanceId = assertValidInstanceId(options.instanceId);
		this.cookieName = instanceCookieName(this.instanceId);
		this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
		this.now = options.now ?? (() => Date.now());
	}

	private pruneExpired(): void {
		const ts = this.now();
		for (const [id, entry] of this.tickets) {
			if (entry.expiresAt <= ts) this.tickets.delete(id);
		}
		for (const [id, entry] of this.sessions) {
			if (entry.record.expiresAt <= ts) this.sessions.delete(id);
		}
	}

	issueBootstrapTicket(ttlMs = MAX_BOOTSTRAP_TICKET_TTL_MS): BootstrapTicketPayload {
		this.pruneExpired();
		const boundedTtl = Math.max(1_000, Math.min(ttlMs, MAX_BOOTSTRAP_TICKET_TTL_MS));
		const ticketBytes = randomBytes(32);
		const csrfBytes = randomBytes(32);
		const ticket = ticketBytes.toString("hex");
		const csrfToken = csrfBytes.toString("hex");
		const expiresAt = this.now() + boundedTtl;
		this.tickets.set(ticket, { ticketBytes, csrfBytes, csrfToken, expiresAt });
		return { instanceId: this.instanceId, ticket, csrfToken, expiresAt };
	}

	redeemBootstrapTicket(
		ticket: string | undefined,
		csrfToken: string | undefined,
	): RedeemedSessionResult | null {
		this.pruneExpired();
		if (!ticket || !HEX_TOKEN_PATTERN.test(ticket)) return null;
		const pending = this.tickets.get(ticket);
		if (!pending) return null;
		// Single-use: consume immediately even if verification fails to prevent replay/oracle attacks.
		this.tickets.delete(ticket);
		if (pending.expiresAt <= this.now()) return null;
		if (!timingSafeEqualHex256(ticket, pending.ticketBytes)) return null;
		if (!timingSafeEqualHex256(csrfToken, pending.csrfBytes)) return null;

		const sessionBytes = randomBytes(32);
		const sessionId = sessionBytes.toString("hex");
		const createdAt = this.now();
		const record: SidecarSessionRecord = {
			sessionId,
			csrfToken: pending.csrfToken,
			cookieName: this.cookieName,
			createdAt,
			expiresAt: createdAt + this.sessionTtlMs,
		};
		this.sessions.set(sessionId, { record, sessionBytes, csrfBytes: pending.csrfBytes });
		return { session: record, setCookieHeader: formatSetCookieHeader(this.cookieName, sessionId) };
	}

	verifySessionCookie(cookieHeader: string | undefined): SidecarSessionRecord | null {
		this.pruneExpired();
		const candidate = parseInstanceCookie(cookieHeader, this.cookieName);
		if (!candidate || !HEX_TOKEN_PATTERN.test(candidate)) return null;
		const entry = this.sessions.get(candidate);
		if (!entry || entry.record.expiresAt <= this.now()) return null;
		return timingSafeEqualHex256(candidate, entry.sessionBytes) ? entry.record : null;
	}

	verifyCsrfToken(session: SidecarSessionRecord, providedCsrf: string | undefined): boolean {
		const entry = this.sessions.get(session.sessionId);
		return entry ? timingSafeEqualHex256(providedCsrf, entry.csrfBytes) : false;
	}

	revokeAll(): void {
		this.tickets.clear();
		this.sessions.clear();
	}

	get activeSessionCount(): number {
		this.pruneExpired();
		return this.sessions.size;
	}
}
