import { describe, expect, it } from "vitest";
import {
	auditHtmlAssetPolicy,
	buildContentSecurityPolicy,
	buildSecurityHeaders,
	filterApprovedExternalCdns,
	generateCspNonce,
	stripDisallowedPreconnects,
} from "./asset-policy";
import {
	buildSidecarThemeTokens,
	sanitizeThemeVariables,
	validateReviewBridgePayload,
} from "./preload-bridge";
import {
	generateOpaqueInstanceId,
	MAX_BOOTSTRAP_TICKET_TTL_MS,
	parseInstanceCookie,
	SessionTicketStore,
} from "./session-ticket";

describe("SessionTicketStore & instance cookie isolation", () => {
	it("enforces single-use bootstrap tickets with TTL <= 30s and timing-safe CSRF", () => {
		let now = 1_000_000;
		const instanceId = generateOpaqueInstanceId();
		const store = new SessionTicketStore({ instanceId, now: () => now });

		const issued = store.issueBootstrapTicket(120_000);
		expect(issued.expiresAt - now).toBeLessThanOrEqual(MAX_BOOTSTRAP_TICKET_TTL_MS);

		const redeemed = store.redeemBootstrapTicket(issued.ticket, issued.csrfToken);
		expect(redeemed).not.toBeNull();
		expect(redeemed?.setCookieHeader).toMatch(
			new RegExp(`^drone_${instanceId}=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=/$`, "u"),
		);
		expect(redeemed?.setCookieHeader).not.toContain("Domain=");

		// Replay of the same one-time ticket MUST fail
		expect(store.redeemBootstrapTicket(issued.ticket, issued.csrfToken)).toBeNull();

		// Expired ticket MUST fail
		const expiring = store.issueBootstrapTicket(5_000);
		now += 6_000;
		expect(store.redeemBootstrapTicket(expiring.ticket, expiring.csrfToken)).toBeNull();
	});

	it("ignores cookies belonging to other sidecar instances (Windows WebView2 InPrivate isolation)", () => {
		const idA = generateOpaqueInstanceId();
		const idB = generateOpaqueInstanceId();
		const storeA = new SessionTicketStore({ instanceId: idA });
		const storeB = new SessionTicketStore({ instanceId: idB });

		const ticketA = storeA.issueBootstrapTicket();
		const ticketB = storeB.issueBootstrapTicket();
		const sessA = storeA.redeemBootstrapTicket(ticketA.ticket, ticketA.csrfToken);
		const sessB = storeB.redeemBootstrapTicket(ticketB.ticket, ticketB.csrfToken);
		expect(sessA).not.toBeNull();
		expect(sessB).not.toBeNull();
		if (!sessA || !sessB) return;

		// Only B's cookie sent to A -> rejected
		expect(storeA.verifySessionCookie(`drone_${idB}=${sessB.session.sessionId}`)).toBeNull();

		// Both cookies present (Windows shared InPrivate store) -> A reads ONLY its own cookie
		const sharedHeader = `drone_${idB}=${sessB.session.sessionId}; drone_${idA}=${sessA.session.sessionId}`;
		const verifiedA = storeA.verifySessionCookie(sharedHeader);
		expect(verifiedA?.sessionId).toBe(sessA.session.sessionId);
		expect(verifiedA && storeA.verifyCsrfToken(verifiedA, ticketA.csrfToken)).toBe(true);
		expect(verifiedA && storeA.verifyCsrfToken(verifiedA, ticketB.csrfToken)).toBe(false);

		// Duplicate same-instance cookie is rejected as ambiguous
		expect(parseInstanceCookie(`drone_${idA}=aaa; drone_${idA}=bbb`, `drone_${idA}`)).toBeNull();

		storeA.revokeAll();
		expect(storeA.verifySessionCookie(sharedHeader)).toBeNull();
	});
});

describe("asset-policy & preload-bridge", () => {
	it("generates unique 128-bit nonces and strict §6.5 CSP without unsafe-eval or fonts.gstatic.com", () => {
		const n1 = generateCspNonce();
		const n2 = generateCspNonce();
		expect(n1).not.toBe(n2);
		expect(n1.length).toBeGreaterThanOrEqual(22);

		const headers = buildSecurityHeaders({ nonce: n1 });
		const csp = headers["Content-Security-Policy"];
		expect(csp).toContain(`script-src 'self' 'nonce-${n1}'`);
		expect(csp).toContain(`style-src 'self' 'nonce-${n1}'`);
		expect(csp).toContain("default-src 'none'");
		expect(csp).toContain("frame-ancestors 'none'");
		expect(csp).toContain("connect-src 'self'");
		expect(csp).not.toContain("unsafe-eval");
		expect(csp).not.toContain("fonts.gstatic.com");
		expect(csp).not.toContain("cdn.jsdelivr.net");
		expect(headers["Referrer-Policy"]).toBe("no-referrer");
		expect(headers["X-Content-Type-Options"]).toBe("nosniff");
		expect(headers["Cache-Control"]).toBe("no-store");

		const filtered = filterApprovedExternalCdns([
			"https://cdn.jsdelivr.net",
			"https://fonts.gstatic.com",
			"https://evil.example.com",
		]);
		expect(filtered).toEqual(["https://cdn.jsdelivr.net"]);
		expect(buildContentSecurityPolicy({ nonce: n2, externalCdns: filtered })).toContain(
			"https://cdn.jsdelivr.net",
		);
	});

	it("flags pdfjs-dist@3.4.120 and fonts.gstatic.com and strips disallowed preconnects", () => {
		const badHtml = `<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><script src="https://cdn.jsdelivr.net/npm/pdfjs-dist@3.4.120/build/pdf.min.js"></script>`;
		const violations = auditHtmlAssetPolicy(badHtml);
		expect(violations.map((v) => v.code)).toEqual(["VULNERABLE_PDFJS", "BLOCKED_FONT_ORIGIN"]);
		expect(stripDisallowedPreconnects(badHtml)).not.toContain("fonts.gstatic.com");
	});

	it("whitelists only --agys-* / --canvas-* CSS variables and validates structured review payloads", () => {
		const warm = buildSidecarThemeTokens("warm-alabaster");
		expect(warm.variables["--canvas-bg"]).toBe("#FAF8F3");
		expect(warm.variables["--agys-primary"]).toBe("#2F6655");

		const glass = buildSidecarThemeTokens("soft-light-glass");
		expect(glass.variables["--agys-primary"]).toBe("#A65438");

		const sanitized = sanitizeThemeVariables({
			"--agys-custom": "#123456",
			"--evil-var": "#ffffff",
			"--canvas-bg": "url(https://evil.example/a.png)",
		});
		expect(sanitized).toEqual({ "--agys-custom": "#123456" });

		expect(validateReviewBridgePayload({ reviewSnippet: "Claim text", locator: "p.14" })).toEqual({
			reviewSnippet: "Claim text",
			locator: "p.14",
			requiresUserReview: true,
		});
		expect(validateReviewBridgePayload({ reviewSnippet: "Only text" })).toBeNull();
	});
});
