import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { hasAsciiControlChars } from "../services/skill-url-parse";

export const MAX_SSH_TRANSFER_BYTES = 50 * 1024 * 1024;
export const MAX_SSH_COMMAND_BYTES = 128 * 1024;

export type SshTransferErrorCode =
	| "invalid_request"
	| "host_not_found"
	| "host_not_allowed"
	| "policy_denied"
	| "tainted_session"
	| "readonly_session"
	| "unsafe_local_path"
	| "unsafe_remote_path"
	| "size_limit_exceeded"
	| "transfer_failed";

export class SshTransferError extends Error {
	constructor(
		readonly code: SshTransferErrorCode,
		message: string,
	) {
		super(message);
		this.name = "SshTransferError";
	}
}

const REMOTE_SHELL_META_RE = /[`$|&;><(){}\\'"*?[\]!#]/u;
const MAX_PATH_CHARS = 4096;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/u;
const SENSITIVE_WRITE_PATTERNS: readonly RegExp[] = [
	/(?:^|\/)\.pi(?:\/|$)/iu,
	/(?:^|\/)\.ssh(?:\/|$)/iu,
	/(?:^|\/)\.aws(?:\/|$)/iu,
	/(?:^|\/)\.gnupg(?:\/|$)/iu,
	/(?:^|\/)\.azure(?:\/|$)/iu,
	/(?:^|\/)\.git(?:\/|$)/iu,
	/(?:^|\/)\.env(?:\.[^/]+)?$/iu,
	/(?:^|\/)(?:\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.bashrc|\.zshrc|\.zprofile|\.profile|\.bash_profile)$/iu,
	/(?:^|\/)(?:auth|credentials|permissions|settings|bot-approvals|review-policy|workspaces|trust|models)\.json$/iu,
	/(?:^|\/)\.?mcp[^/]*\.json$/iu,
	/(?:^|\/)(?:id_(?:rsa|ed25519)[^/]*|[^/]*\.(?:pem|key|p12|pfx))$/iu,
];

export interface SafeLocalPathOptions {
	readonly baseCwd?: string;
	readonly deniedRoots?: readonly string[];
}

export function validateRemoteTransferPath(raw: unknown): string {
	if (typeof raw !== "string") {
		throw new SshTransferError("unsafe_remote_path", "Remote path must be a non-empty string");
	}
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > MAX_PATH_CHARS) {
		throw new SshTransferError("unsafe_remote_path", "Remote path is empty or exceeds maximum length");
	}
	if (hasAsciiControlChars(trimmed)) {
		throw new SshTransferError(
			"unsafe_remote_path",
			"Remote path must not contain control or NUL characters",
		);
	}
	if (REMOTE_SHELL_META_RE.test(trimmed)) {
		throw new SshTransferError("unsafe_remote_path", "Remote path contains disallowed shell metacharacters");
	}
	const normalized = trimmed.replaceAll("\\", "/");
	if (!normalized.startsWith("/") && !normalized.startsWith("~/")) {
		throw new SshTransferError("unsafe_remote_path", "Remote path must be absolute or home-relative (~/)");
	}
	if (normalized.endsWith("/")) {
		throw new SshTransferError("unsafe_remote_path", "Remote path must target a file, not a directory");
	}
	const body = normalized.startsWith("~/") ? normalized.slice(2) : normalized.slice(1);
	const segments = body.split("/").filter(Boolean);
	if (segments.length === 0 || segments.some((segment) => segment === ".." || segment === ".")) {
		throw new SshTransferError("unsafe_remote_path", "Remote path contains invalid or traversal segments");
	}
	return normalized;
}

export function clampTransferMaxBytes(requested: unknown): number {
	if (requested === undefined || requested === null) return MAX_SSH_TRANSFER_BYTES;
	if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) {
		throw new SshTransferError("invalid_request", "maxBytes must be a positive number");
	}
	if (requested > MAX_SSH_TRANSFER_BYTES) {
		throw new SshTransferError(
			"size_limit_exceeded",
			`Requested transfer limit exceeds hard cap of ${MAX_SSH_TRANSFER_BYTES} bytes (50 MiB)`,
		);
	}
	return Math.floor(requested);
}

function isWithinRoot(root: string, candidate: string): boolean {
	const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
	const normCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate;
	const rel = relative(normRoot, normCandidate);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isSensitiveWriteTarget(targetPath: string): boolean {
	const normalized = targetPath.replaceAll("\\", "/");
	return SENSITIVE_WRITE_PATTERNS.some((pattern) => pattern.test(normalized));
}

async function resolveExistingRoots(roots: readonly string[]): Promise<string[]> {
	const resolved: string[] = [];
	for (const root of roots) {
		if (typeof root !== "string" || !root.trim()) continue;
		try {
			resolved.push(await realpath(resolve(root)));
		} catch {
			// Skip nonexistent root candidates.
		}
	}
	return resolved;
}

async function resolveAllowedRoots(roots: readonly string[]): Promise<string[]> {
	const resolved = await resolveExistingRoots(roots);
	if (resolved.length === 0) {
		throw new SshTransferError("unsafe_local_path", "No valid trusted workspace root available");
	}
	return resolved;
}

async function findExistingAncestor(targetPath: string): Promise<string> {
	let current = targetPath;
	for (;;) {
		try {
			await lstat(current);
			return current;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				throw new SshTransferError("unsafe_local_path", "Unable to inspect local parent directory");
			}
			const parent = dirname(current);
			if (parent === current) {
				throw new SshTransferError("unsafe_local_path", "Local path has no existing ancestor directory");
			}
			current = parent;
		}
	}
}

async function resolveSafeReadPath(
	candidate: string,
	rawPath: string,
	realRoots: readonly string[],
	maxBytes: number,
): Promise<string> {
	let linkInfo: Awaited<ReturnType<typeof lstat>>;
	try {
		linkInfo = await lstat(candidate);
	} catch {
		throw new SshTransferError("unsafe_local_path", `Local source file does not exist: ${rawPath}`);
	}
	let realCandidate: string;
	try {
		realCandidate = await realpath(candidate);
	} catch {
		throw new SshTransferError("unsafe_local_path", `Local source path cannot be resolved: ${rawPath}`);
	}
	if (!realRoots.some((root) => isWithinRoot(root, realCandidate))) {
		throw new SshTransferError("unsafe_local_path", "Local source path escapes trusted workspace");
	}
	const fileStat = linkInfo.isSymbolicLink() ? await stat(realCandidate) : linkInfo;
	if (!fileStat.isFile()) {
		throw new SshTransferError("unsafe_local_path", "Local source path must be a regular file");
	}
	if (fileStat.size > maxBytes) {
		throw new SshTransferError(
			"size_limit_exceeded",
			`Local file size (${fileStat.size} bytes) exceeds limit (${maxBytes} bytes)`,
		);
	}
	return realCandidate;
}

async function resolveSafeWritePath(
	candidate: string,
	realRoots: readonly string[],
	deniedRoots: readonly string[],
): Promise<string> {
	try {
		const existing = await lstat(candidate);
		if (existing.isSymbolicLink()) {
			throw new SshTransferError("unsafe_local_path", "Refusing to overwrite symlink destination");
		}
		if (existing.isDirectory()) {
			throw new SshTransferError("unsafe_local_path", "Local destination path is a directory");
		}
		if (!existing.isFile() || existing.nlink > 1) {
			throw new SshTransferError(
				"unsafe_local_path",
				"Refusing to overwrite non-regular or hard-linked destination",
			);
		}
	} catch (error) {
		if (error instanceof SshTransferError) throw error;
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw new SshTransferError("unsafe_local_path", "Unable to validate local destination path");
		}
	}
	const ancestor = await findExistingAncestor(dirname(candidate));
	let realAncestor: string;
	try {
		realAncestor = await realpath(ancestor);
	} catch {
		throw new SshTransferError("unsafe_local_path", "Local destination ancestor symlink cannot be resolved");
	}
	if (!realRoots.some((root) => isWithinRoot(root, realAncestor))) {
		throw new SshTransferError("unsafe_local_path", "Local destination path escapes trusted workspace");
	}
	const resolvedTarget = resolve(realAncestor, relative(ancestor, candidate));
	if (!realRoots.some((root) => isWithinRoot(root, resolvedTarget))) {
		throw new SshTransferError("unsafe_local_path", "Local destination path escapes trusted workspace");
	}
	if (deniedRoots.some((root) => isWithinRoot(root, resolvedTarget))) {
		throw new SshTransferError(
			"unsafe_local_path",
			"Local destination path falls within a protected directory",
		);
	}
	if (isSensitiveWriteTarget(resolvedTarget)) {
		throw new SshTransferError("unsafe_local_path", "Refusing to overwrite sensitive configuration path");
	}
	return resolvedTarget;
}

async function resolveRelativeBase(
	baseCwd: string | undefined,
	realRoots: readonly string[],
): Promise<string> {
	const primaryRoot = realRoots[0];
	if (!primaryRoot) {
		throw new SshTransferError("unsafe_local_path", "No trusted workspace root available");
	}
	if (!baseCwd?.trim()) return primaryRoot;
	if (hasAsciiControlChars(baseCwd) || baseCwd.startsWith("\\\\") || baseCwd.startsWith("//")) {
		throw new SshTransferError("unsafe_local_path", "Working directory is invalid");
	}
	let realBase: string;
	try {
		realBase = await realpath(resolve(baseCwd.trim()));
	} catch {
		throw new SshTransferError("unsafe_local_path", "Working directory does not exist");
	}
	if (!realRoots.some((root) => isWithinRoot(root, realBase))) {
		throw new SshTransferError("unsafe_local_path", "Working directory escapes trusted workspace");
	}
	return realBase;
}

export async function resolveSafeLocalPath(
	rawPath: unknown,
	allowedRoots: readonly string[],
	mode: "read" | "write",
	maxBytes = MAX_SSH_TRANSFER_BYTES,
	options?: SafeLocalPathOptions,
): Promise<string> {
	if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.length > MAX_PATH_CHARS) {
		throw new SshTransferError("unsafe_local_path", "Local path must be a non-empty string");
	}
	if (hasAsciiControlChars(rawPath)) {
		throw new SshTransferError("unsafe_local_path", "Local path must not contain control or NUL characters");
	}
	if (rawPath.startsWith("\\\\") || rawPath.startsWith("//")) {
		throw new SshTransferError("unsafe_local_path", "UNC and network share paths are not allowed");
	}
	if (process.platform !== "win32" && WINDOWS_DRIVE_RE.test(rawPath)) {
		throw new SshTransferError("unsafe_local_path", "Windows drive paths are not allowed on POSIX hosts");
	}
	if (rawPath.split(/[\\/]/u).some((segment) => segment === "..")) {
		throw new SshTransferError("unsafe_local_path", "Local path must not contain '..' traversal segments");
	}
	const realRoots = await resolveAllowedRoots(allowedRoots);
	const baseDir = await resolveRelativeBase(options?.baseCwd, realRoots);
	const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(baseDir, rawPath);
	if (mode === "read") return resolveSafeReadPath(candidate, rawPath, realRoots, maxBytes);
	const deniedRoots = options?.deniedRoots?.length ? await resolveExistingRoots(options.deniedRoots) : [];
	return resolveSafeWritePath(candidate, realRoots, deniedRoots);
}
