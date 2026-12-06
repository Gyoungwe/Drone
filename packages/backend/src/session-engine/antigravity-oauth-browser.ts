import {
	chmodSync,
	copyFileSync,
	lstatSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const CAPTURE_ENV = "DRONE_ANTIGRAVITY_OAUTH_CAPTURE_FILE";
const UPSTREAM_HEADLESS_CAPTURE_ENV = "PI_ANTIGRAVITY_OAUTH_CAPTURE_FILE";
const MAX_CAPTURE_BYTES = 64 * 1024;
const POLL_INTERVAL_MS = 50;

export interface AntigravityOAuthBrowserCapture {
	/** Apply the temporary `BROWSER` capture overlay without clobbering upstream headless capture. */
	applyEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
	/** Stop polling and remove the temporary `0700` directory. */
	dispose(): void;
}

export interface AntigravityOAuthBrowserCaptureOptions {
	onAuthUrl: (url: string) => void;
	signal?: AbortSignal;
	platform?: NodeJS.Platform;
	pollIntervalMs?: number;
}

function validateLoopbackRedirect(url: URL): void {
	if (
		url.protocol !== "http:" ||
		!(url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]") ||
		!url.port ||
		url.username ||
		url.password
	) {
		throw new Error("Antigravity OAuth redirect is not a valid loopback URL");
	}
}

/**
 * Validate a captured Google OAuth authorization URL and ensure `prompt` includes `select_account`
 * (removing `none`) so desktop re-login always lets the user pick or switch Google accounts.
 */
export function rewriteAntigravityAuthUrl(rawUrl: string): string {
	let url: URL;
	try {
		url = new URL(rawUrl.trim());
	} catch {
		throw new Error("Antigravity produced an invalid OAuth authorization URL");
	}
	if (
		url.protocol !== "https:" ||
		url.hostname !== "accounts.google.com" ||
		url.pathname !== "/o/oauth2/v2/auth" ||
		url.port ||
		url.username ||
		url.password
	) {
		throw new Error("Antigravity produced an unexpected OAuth authorization URL");
	}
	const redirect = url.searchParams.get("redirect_uri");
	const state = url.searchParams.get("state");
	if (!redirect || !state) {
		throw new Error("Antigravity OAuth URL is missing redirect or state data");
	}
	let redirectUrl: URL;
	try {
		redirectUrl = new URL(redirect);
	} catch {
		throw new Error("Antigravity OAuth redirect is not a valid loopback URL");
	}
	validateLoopbackRedirect(redirectUrl);
	const prompts = new Set(url.searchParams.get("prompt")?.split(/\s+/u).filter(Boolean));
	prompts.delete("none");
	prompts.add("select_account");
	url.searchParams.set("prompt", [...prompts].join(" "));
	return url.toString();
}

function readCapturedUrl(captureFile: string): string | null {
	try {
		const info = lstatSync(captureFile);
		if (!info.isFile() || info.size === 0 || info.size > MAX_CAPTURE_BYTES) return null;
		const text = readFileSync(captureFile, "utf8").trim();
		return text.length > 0 ? text : null;
	} catch {
		return null;
	}
}

/**
 * Intercept the OAuth URL that `agy_acp_server.par` hands to `$BROWSER` during desktop login,
 * rewrite `prompt=select_account`, and emit it to the host (`auth_url`) while leaving the server's
 * own loopback listener (`127.0.0.1:<port>`) running for zero-copy-paste callback completion.
 */
export function createAntigravityOAuthBrowserCapture(
	options: AntigravityOAuthBrowserCaptureOptions,
): AntigravityOAuthBrowserCapture | null {
	if ((options.platform ?? process.platform) === "win32") return null;

	const directory = mkdtempSync(join(tmpdir(), "drone-agy-oauth-"));
	chmodSync(directory, 0o700);
	const captureFile = join(directory, "authorization-url");
	const browserScript = join(directory, "capture-browser");
	const scriptBody = `#!/bin/sh\numask 077\ntmp="$${CAPTURE_ENV}.$$"\nprintf '%s\\n' "$1" > "$tmp" && mv -f "$tmp" "$${CAPTURE_ENV}"\n`;
	writeFileSync(browserScript, scriptBody, { mode: 0o700 });
	chmodSync(browserScript, 0o700);
	const xdgOpen = join(directory, "xdg-open");
	copyFileSync(browserScript, xdgOpen);
	chmodSync(xdgOpen, 0o700);

	const state = {
		disposed: false,
		delivered: false,
		timer: undefined as ReturnType<typeof setInterval> | undefined,
	};

	const stopPolling = () => {
		if (state.timer !== undefined) {
			clearInterval(state.timer);
			state.timer = undefined;
		}
	};

	const checkCapture = () => {
		if (state.disposed || state.delivered || options.signal?.aborted) {
			stopPolling();
			return;
		}
		const rawUrl = readCapturedUrl(captureFile);
		if (!rawUrl) return;
		rmSync(captureFile, { force: true });
		let rewritten: string;
		try {
			rewritten = rewriteAntigravityAuthUrl(rawUrl);
		} catch {
			// Ignore malformed or unexpected browser invocations and keep polling for the real OAuth URL.
			return;
		}
		state.delivered = true;
		stopPolling();
		options.onAuthUrl(rewritten);
	};

	state.timer = setInterval(checkCapture, options.pollIntervalMs ?? POLL_INTERVAL_MS);
	state.timer.unref?.();
	options.signal?.addEventListener("abort", stopPolling, { once: true });

	return {
		applyEnv(baseEnv) {
			if (baseEnv[UPSTREAM_HEADLESS_CAPTURE_ENV]) return baseEnv;
			return {
				...baseEnv,
				BROWSER: browserScript,
				[CAPTURE_ENV]: captureFile,
				PATH: `${directory}${delimiter}${baseEnv.PATH ?? ""}`,
			};
		},
		dispose() {
			if (state.disposed) return;
			state.disposed = true;
			stopPolling();
			options.signal?.removeEventListener("abort", stopPolling);
			rmSync(directory, { recursive: true, force: true });
		},
	};
}
