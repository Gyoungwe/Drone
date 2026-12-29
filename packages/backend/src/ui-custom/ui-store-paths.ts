import { isAbsolute, resolve } from "node:path";
import { isDroneSafeMode, realpathNative, resolveCanonicalProjectTrust } from "@gyoungwe/drone-contracts";
import { ProjectTrustStore } from "../session-engine/engine";

export interface UiStoreContextOptions {
	readonly cwd?: string;
	readonly safeMode?: boolean;
	readonly lookupTrust?: (resolvedAgentDir: string, targetCwd: string) => boolean | null;
}

export interface ResolvedUiStoreContext {
	readonly resolvedAgentDir: string;
	readonly projectCwd: string | null;
	readonly isSafeMode: () => boolean;
	readonly isProjectTrusted: () => boolean;
}

function defaultLookupTrust(agentDir: string, targetCwd: string): boolean | null {
	try {
		return new ProjectTrustStore(agentDir).get(targetCwd);
	} catch {
		return null;
	}
}

export function resolveUiStoreContext(
	agentDir: string,
	options: UiStoreContextOptions = {},
): ResolvedUiStoreContext {
	const { cwd } = options;
	if (cwd !== undefined && (!cwd || cwd.includes("\0") || !isAbsolute(cwd))) {
		throw new Error("Invalid cwd: must be an absolute path");
	}
	const resolvedAgentDir = (() => {
		try {
			return realpathNative(resolve(agentDir));
		} catch {
			return resolve(agentDir);
		}
	})();
	const projectCwd = cwd
		? (() => {
				try {
					return realpathNative(cwd);
				} catch {
					throw new Error("Invalid cwd: directory does not exist or is inaccessible");
				}
			})()
		: null;
	const lookupTrust = options.lookupTrust ?? defaultLookupTrust;
	return {
		resolvedAgentDir,
		projectCwd,
		isSafeMode: () => options.safeMode ?? isDroneSafeMode(),
		isProjectTrusted: () =>
			Boolean(
				cwd && projectCwd && resolveCanonicalProjectTrust(resolvedAgentDir, cwd, projectCwd, lookupTrust),
			),
	};
}

export function sanitizeUiTamperReason(reason: string | undefined, fallback: string): string {
	if (!reason) return "tampered";
	if (reason.includes("Seal SHA-256 mismatch")) return "Seal SHA-256 mismatch";
	if (reason.includes("symlink rejected")) return "Symlink rejected";
	if (reason.includes("Invalid ui ")) return "Invalid or oversized file";
	if (reason.includes("Forbidden key") || reason.includes("non-plain object")) return "Forbidden object key";
	if (
		reason.includes("Unsafe ") ||
		reason.includes("Disallowed ") ||
		reason.includes("Invalid UI ") ||
		reason.includes("Invalid UiSpec") ||
		reason.includes("Project UI overrides")
	) {
		return "Schema validation failed";
	}
	if (reason.includes("JSON")) return "Corrupted JSON";
	return fallback;
}
