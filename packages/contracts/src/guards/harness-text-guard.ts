import { CONTROL_CHAR_ALLOW_TAB_NEWLINE_RE } from "./control-chars.ts";
import { scanMcpToolDefinitions } from "./skill-scanner.ts";

const INVISIBLE_CHAR_RE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const BLOCKED_WARNING_RULES = new Set(["pipe-to-shell", "suspicious-webhook-url"]);

/**
 * Recursively rejects prototype-pollution keys (`__proto__`, `constructor`, `prototype`)
 * and non-plain objects in untrusted configuration payloads.
 */
export function assertNoForbiddenKeys(value: unknown, path = "override"): void {
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i += 1) assertNoForbiddenKeys(value[i], `${path}[${i}]`);
		return;
	}
	if (!value || typeof value !== "object") return;
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		throw new Error(`Invalid non-plain object in config ${path}`);
	}
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key !== "string" || FORBIDDEN_OBJECT_KEYS.has(key)) {
			throw new Error(`Forbidden key "${String(key)}" in config ${path}`);
		}
		assertNoForbiddenKeys((value as Record<string, unknown>)[key], `${path}.${key}`);
	}
}

/**
 * Recursively scans configuration strings for control characters, invisible/BiDi Unicode
 * steganography, prompt-injection hijacks, pipe-to-shell commands, and webhook URLs.
 */
export function scanHarnessText(value: unknown, path = "override"): void {
	if (typeof value === "string") {
		if (CONTROL_CHAR_ALLOW_TAB_NEWLINE_RE.test(value) || INVISIBLE_CHAR_RE.test(value)) {
			throw new Error(`Unsafe invisible, control, or BiDi character in ${path}`);
		}
		const scan = scanMcpToolDefinitions("harness-override", [{ name: path, description: value }]);
		const blocking = scan.findings.filter(
			(item) => item.severity === "critical" || BLOCKED_WARNING_RULES.has(item.ruleId),
		);
		if (scan.blocked || blocking.length > 0) {
			const detail = blocking.map((item) => item.ruleId).join(", ");
			throw new Error(`Unsafe config text blocked (${detail || "security-scan"}) at ${path}`);
		}
		return;
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i += 1) {
			scanHarnessText(value[i], `${path}[${i}]`);
		}
		return;
	}
	if (value && typeof value === "object") {
		for (const [key, child] of Object.entries(value)) {
			scanHarnessText(child, `${path}.${key}`);
		}
	}
}
