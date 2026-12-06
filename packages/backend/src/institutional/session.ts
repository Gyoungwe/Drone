import { createLogger } from "../log";
import {
	buildProxiedUrl,
	detectAndSaveTemplateFromUrl,
	loadInstitutionalConfig,
	touchInstitutionalLogin,
} from "./config";

const log = createLogger("institutional-session");

const PARTITION = "persist:drone-institutional";

export interface InstitutionalFetchOptions {
	timeoutMs?: number;
	headers?: Record<string, string>;
}

export interface InstitutionalFetchResult {
	status: number;
	headers: Record<string, string>;
	body: Uint8Array;
	finalUrl: string;
}

/**
 * Host-injected browser/session port for institutional access.
 * Keeps `@drone/backend` free of direct `electron` runtime dependencies.
 */
export interface InstitutionalBrowserPort {
	getCookiesCount(partition: string): Promise<number>;
	clearSession(partition: string): Promise<void>;
	openWindow(partition: string, url: string, onNavigate: (url: string) => Promise<void>): Promise<void>;
	fetch(
		partition: string,
		url: string,
		options?: InstitutionalFetchOptions,
	): Promise<InstitutionalFetchResult>;
}

const portHolder: { current: InstitutionalBrowserPort | null } = { current: null };

export function setInstitutionalBrowserPort(port: InstitutionalBrowserPort | null): void {
	portHolder.current = port;
}

function requireBrowserPort(): InstitutionalBrowserPort {
	if (!portHolder.current) throw new Error("Electron unavailable");
	return portHolder.current;
}

export function getPartitionName(): string {
	return PARTITION;
}

export function isElectronAvailable(): boolean {
	return Boolean(portHolder.current);
}

export async function getInstitutionalCookiesCount(): Promise<number> {
	const port = portHolder.current;
	if (!port) return 0;
	try {
		return await port.getCookiesCount(PARTITION);
	} catch {
		return 0;
	}
}

export async function hasInstitutionalSessionCookies(): Promise<boolean> {
	return (await getInstitutionalCookiesCount()) > 0;
}

export async function clearInstitutionalSession(): Promise<void> {
	const port = portHolder.current;
	if (!port) return;
	try {
		await port.clearSession(PARTITION);
		log.info("institutional session cleared");
	} catch (err) {
		log.warn("failed to clear institutional session", err);
		throw err;
	}
}

async function handleInstitutionalNavigate(url: string): Promise<void> {
	log.info("institutional window navigated", { url: url.slice(0, 200) });
	try {
		await touchInstitutionalLogin(url);
		await detectAndSaveTemplateFromUrl(url);
	} catch {
		/* non-fatal navigation metadata hook */
	}
}

export async function openInstitutionalLoginWindow(url?: string): Promise<{ url: string }> {
	const port = requireBrowserPort();
	const cfg = await loadInstitutionalConfig();
	const target =
		url ||
		cfg.lastLoginUrl ||
		cfg.ezproxyTemplate?.replace("%s", "") ||
		"https://www.google.com/search?q=institutional+login";
	let initialUrl = target;
	if (initialUrl.includes("%s")) initialUrl = initialUrl.replace("%s", "https://www.nature.com/");
	try {
		new URL(initialUrl);
	} catch {
		initialUrl = "https://www.google.com/";
	}
	await port.openWindow(PARTITION, initialUrl, handleInstitutionalNavigate);
	return { url: initialUrl };
}

export async function openInstitutionalUrlInWindow(url: string): Promise<{ url: string }> {
	const port = requireBrowserPort();
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error("Invalid URL");
	}
	if (!/^https?:$/.test(parsed.protocol)) throw new Error("Only http(s) URLs allowed");
	const cfg = await loadInstitutionalConfig();
	const proxied = cfg.ezproxyTemplate ? buildProxiedUrl(url, cfg.ezproxyTemplate) : null;
	const finalUrl = proxied || url;
	await port.openWindow(PARTITION, finalUrl, handleInstitutionalNavigate);
	return { url: finalUrl };
}

export async function institutionalFetch(
	url: string,
	options: InstitutionalFetchOptions = {},
): Promise<InstitutionalFetchResult> {
	const port = portHolder.current;
	if (!port) throw new Error("Electron session unavailable");
	return port.fetch(PARTITION, url, options);
}

export async function institutionalFetchWithFallback(
	url: string,
	proxiedUrl: string | null,
	options: InstitutionalFetchOptions = {},
): Promise<{
	via: "direct" | "ezproxy" | "institutional_session";
	result: InstitutionalFetchResult;
} | null> {
	const candidates: Array<{ via: "ezproxy" | "institutional_session"; url: string }> = [];
	if (proxiedUrl) candidates.push({ via: "ezproxy", url: proxiedUrl });
	candidates.push({ via: "institutional_session", url });

	for (const cand of candidates) {
		try {
			const result = await institutionalFetch(cand.url, options);
			if (result.status >= 200 && result.status < 400) {
				const ct = result.headers["content-type"] || "";
				if (ct.includes("text/html") && result.body.byteLength < 50_000) {
					const text = new TextDecoder().decode(result.body.slice(0, 4000)).toLowerCase();
					if (
						text.includes("shibboleth") ||
						(text.includes("login") && text.includes("password")) ||
						(text.includes("ezproxy") && text.includes("login")) ||
						text.includes("openathens") ||
						text.includes("institutional access")
					) {
						if (cand.via === "ezproxy" && candidates.length > 1) continue;
					}
				}
				return { via: cand.via, result };
			}
		} catch (err) {
			log.warn(`institutional fetch failed for ${cand.via} ${cand.url}`, err);
		}
	}
	return null;
}
