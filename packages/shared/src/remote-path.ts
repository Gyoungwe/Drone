const REMOTE_PATH_MAX_LEN = 1024;
const REMOTE_SHELL_META_RE = /[`$|&;><(){}\\'"*?[\]!#]/u;

function hasUnsafeControlOrFormatChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (
			code < 0x20 ||
			(code >= 0x7f && code <= 0x9f) ||
			code === 0x061c ||
			code === 0x200e ||
			code === 0x200f ||
			code === 0x2028 ||
			code === 0x2029 ||
			(code >= 0x202a && code <= 0x202e) ||
			(code >= 0x2066 && code <= 0x2069) ||
			code === 0xfeff
		) {
			return true;
		}
	}
	return false;
}

function validateRemotePathBase(raw: unknown, label: string): string {
	if (typeof raw !== "string") throw new Error(`${label} must be a non-empty string`);
	if (raw.length > REMOTE_PATH_MAX_LEN)
		throw new Error(`${label} is empty or exceeds ${REMOTE_PATH_MAX_LEN} characters`);
	if (hasUnsafeControlOrFormatChar(raw))
		throw new Error(`${label} must not contain control, line-break, or NUL characters`);
	const trimmed = raw.trim();
	if (!trimmed) throw new Error(`${label} is empty or exceeds ${REMOTE_PATH_MAX_LEN} characters`);
	if (REMOTE_SHELL_META_RE.test(trimmed))
		throw new Error(`${label} contains disallowed shell metacharacters`);
	if (trimmed.startsWith("~") && trimmed !== "~" && !trimmed.startsWith("~/"))
		throw new Error(`${label} must not reference another user's home directory`);
	if (trimmed !== "~" && !trimmed.startsWith("/") && !trimmed.startsWith("~/"))
		throw new Error(`${label} must start with / or ~/`);
	return trimmed;
}

function assertNoTraversal(path: string, label: string): string[] {
	const body = path.startsWith("~/") ? path.slice(2) : path.startsWith("/") ? path.slice(1) : "";
	const segments = body.split("/").filter(Boolean);
	if (segments.some((seg) => seg === ".." || seg === "."))
		throw new Error(`${label} must not contain . or .. traversal segments`);
	return segments;
}

/**
 * Validates and normalizes a remote POSIX directory path (`/` or `~/`).
 * Rejects empty strings, >1024 chars, control/NUL chars, shell metacharacters, `~otheruser`, and `..` traversal.
 */
export function validateRemoteDirPath(raw: unknown): string {
	const trimmed = validateRemotePathBase(raw, "Remote directory path");
	if (trimmed === "~" || trimmed === "~/") return "~/";
	if (trimmed === "/") return "/";
	const segments = assertNoTraversal(trimmed, "Remote directory path");
	const prefix = trimmed.startsWith("~/") ? "~/" : "/";
	return segments.length === 0 ? prefix : `${prefix}${segments.join("/")}`;
}

/**
 * Validates and normalizes a remote POSIX regular file path (`/` or `~/`).
 * Rejects trailing slashes, directory-only roots, control/NUL chars, shell metacharacters, `~otheruser`, and `..` traversal.
 */
export function validateRemoteFilePath(raw: unknown): string {
	const trimmed = validateRemotePathBase(raw, "Remote file path");
	if (trimmed === "~" || trimmed === "~/" || trimmed === "/" || trimmed.endsWith("/"))
		throw new Error("Remote file path must target a file, not a directory");
	const segments = assertNoTraversal(trimmed, "Remote file path");
	if (segments.length === 0) throw new Error("Remote file path must target a file, not a directory");
	const prefix = trimmed.startsWith("~/") ? "~/" : "/";
	return `${prefix}${segments.join("/")}`;
}
