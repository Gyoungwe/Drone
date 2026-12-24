import { homedir } from "node:os";
import { resolve } from "node:path";
import { redactRecall, scrubSecrets } from "@gyoungwe/drone-contracts";
import { realpathNativeSafe } from "./rsi-audit-fs";
import type { RsiAuditBundle } from "./rsi-audit-scan";

export {
	assertContainedInRoot,
	assertSafeRsiPath,
	ensurePrivateDirTree,
	isWithinRootNoSymlink,
	listRecentFiles,
	lstatSafe,
	RSI_MAX_SINGLE_FILE_BYTES,
	readBoundedFile,
	realpathNativeSafe,
} from "./rsi-audit-fs";

export const RSI_MAX_SCANNED_SESSIONS = 50;
export const RSI_MAX_TOTAL_READ_BYTES = 20 * 1024 * 1024;
export const RSI_MAX_BUNDLE_BYTES = 32 * 1024;
export const RSI_MAX_ERROR_CHARS = 300;
export const RSI_MAX_USER_SAMPLE_CHARS = 240;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SECRET_KEY_RE =
	/(?:^|[_-])(?:api[_-]?key|apikey|access[_-]?key|secret|secret[_-]?key|private[_-]?key|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd|pass|credential|credentials|cookie|authorization|auth)$/i;
const EXTRA_PRIVATE_KEY_RE =
	/-----BEGIN\s+[A-Z0-9 \t\r\n]{0,40}PRIVATE KEY BLOCK-----[\s\S]*?(?:-----END\s+[A-Z0-9 \t\r\n]{0,40}PRIVATE KEY BLOCK-----|$)/gi;
const MULTILINE_AUTH_RE = /\b((?:bearer|basic)[ \t]*[\r\n]+[ \t]*)[^\s,;"']+/gi;
const EXTRA_VENDOR_TOKEN_RE =
	/(?<![A-Za-z0-9])(?:hf_[A-Za-z0-9]{16,}|xapp-[A-Za-z0-9-]{8,}|pypi-[A-Za-z0-9_-]{16,}|(?:rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/g;
const WS_URL_RE = /\bwss?:\/\/[^\s<>()"'`]+/giu;

const escapeRe = (value: string): string => value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

function pathVariants(rawPath: string): string[] {
	const out = new Set<string>();
	const add = (p: string | null) => {
		if (!p) return;
		out.add(p);
		const fwd = p.replaceAll("\\", "/");
		if (fwd !== p) out.add(fwd);
	};
	const resolved = resolve(rawPath);
	add(resolved);
	add(realpathNativeSafe(resolved));
	return [...out].sort((a, b) => b.length - a.length);
}

function stripWsUrls(text: string): string {
	return text.replaceAll(WS_URL_RE, (raw) => {
		try {
			const parsed = new URL(raw);
			if (!parsed.username && !parsed.password && !parsed.search && !parsed.hash) return raw;
			parsed.username = "";
			parsed.password = "";
			parsed.search = "";
			parsed.hash = "";
			return parsed.toString();
		} catch {
			return "[redacted URL]";
		}
	});
}

function redactPathsAndSecrets(raw: string, projectRoots: readonly string[]): string {
	const pre = stripWsUrls(raw)
		.replaceAll(EXTRA_PRIVATE_KEY_RE, "[REDACTED]")
		.replaceAll(MULTILINE_AUTH_RE, "$1[REDACTED]")
		.replaceAll(EXTRA_VENDOR_TOKEN_RE, "[REDACTED]");
	let text = scrubSecrets(redactRecall(pre));
	projectRoots.forEach((root, idx) => {
		if (!root) return;
		for (const variant of pathVariants(root)) {
			text = text.replaceAll(new RegExp(escapeRe(variant), "gi"), `<PROJECT_${idx + 1}>`);
		}
	});
	const homes = new Set(
		[homedir(), process.env.HOME, process.env.USERPROFILE].filter((v): v is string => Boolean(v)),
	);
	for (const h of homes) {
		for (const variant of pathVariants(h)) {
			text = text.replaceAll(new RegExp(escapeRe(variant), "gi"), "<HOME>");
		}
	}
	text = text
		.replaceAll(/[A-Za-z]:\\Users\\[^\\\s"'`<>|]+/gi, "<HOME>")
		.replaceAll(/\/(?:Users|home)\/[^/\s"'`<>|]+/g, "<HOME>");
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip control chars
	return text.replaceAll(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " ");
}

export function scrubRsiText(raw: string, limit: number, projectRoots: readonly string[] = []): string {
	const text = redactPathsAndSecrets(raw, projectRoots).replaceAll(/\s+/g, " ").trim();
	return text.length > limit ? `${text.slice(0, Math.max(1, limit - 1))}…` : text;
}

export function scrubRsiMarkdown(raw: string, limit: number, projectRoots: readonly string[] = []): string {
	const text = redactPathsAndSecrets(raw, projectRoots).replaceAll(/\r\n?/g, "\n").trim();
	return text.length > limit ? `${text.slice(0, Math.max(1, limit - 1))}…` : text;
}

function isSecretKey(key: string): boolean {
	return SECRET_KEY_RE.test(key.replaceAll(/([a-z0-9])([A-Z])/g, "$1_$2"));
}

function redactSecretBranch(val: unknown, ancestors: WeakSet<object>, depth: number): unknown {
	if (typeof val === "string" || typeof val === "number") return "[REDACTED]";
	if (val === null || typeof val !== "object") return val;
	if (depth >= 12) return "[Truncated]";
	if (ancestors.has(val)) return "[Circular]";
	ancestors.add(val);
	try {
		if (Array.isArray(val)) return val.map((item) => redactSecretBranch(item, ancestors, depth + 1));
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(val)) {
			if (!FORBIDDEN_KEYS.has(k)) out[k] = redactSecretBranch(v, ancestors, depth + 1);
		}
		return out;
	} finally {
		ancestors.delete(val);
	}
}

export function scrubRsiValue(
	val: unknown,
	limit: number,
	projectRoots: readonly string[] = [],
	ancestors = new WeakSet<object>(),
	depth = 0,
): unknown {
	if (typeof val === "string") return scrubRsiText(val, limit, projectRoots);
	if (val === null || typeof val !== "object") return val;
	if (depth >= 12) return "[Truncated]";
	if (ancestors.has(val)) return "[Circular]";
	ancestors.add(val);
	try {
		if (Array.isArray(val)) {
			return val.map((item) => scrubRsiValue(item, limit, projectRoots, ancestors, depth + 1));
		}
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(val)) {
			if (FORBIDDEN_KEYS.has(k)) continue;
			out[k] = isSecretKey(k)
				? redactSecretBranch(v, ancestors, depth + 1)
				: scrubRsiValue(v, limit, projectRoots, ancestors, depth + 1);
		}
		return out;
	} finally {
		ancestors.delete(val);
	}
}

export function serializeAuditBundle(bundle: RsiAuditBundle): string {
	const clone: RsiAuditBundle = structuredClone(bundle);
	const trimLists = [
		clone.anomalies.repeatedToolErrors,
		clone.anomalies.shortUtteranceMisroutes,
		clone.anomalies.compactionReworks,
		clone.anomalies.tokenSpikes,
		clone.anomalies.manualOverrides,
		clone.synthesizedCases,
		clone.verifiedPassRuns,
	];
	let json = JSON.stringify(clone);
	while (Buffer.byteLength(json, "utf8") > RSI_MAX_BUNDLE_BYTES) {
		let trimmed = false;
		for (const list of trimLists) {
			if (list.length > 0) {
				list.pop();
				trimmed = true;
			}
		}
		if (!trimmed) break;
		json = JSON.stringify(clone);
	}
	if (Buffer.byteLength(json, "utf8") > RSI_MAX_BUNDLE_BYTES) {
		const trimmedClone: RsiAuditBundle = {
			...clone,
			health: { ...clone.health, topFailingTools: [] },
			memoryGroom: { ...clone.memoryGroom, unsupportedReason: undefined },
		};
		json = JSON.stringify(trimmedClone);
	}
	return json;
}
