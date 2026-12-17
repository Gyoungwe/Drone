import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { type NshHostContext, NshHostError } from "../types";

export interface ProjectScope {
	readonly cwd: string;
	readonly projectTrusted: boolean;
}

/** The trust Drone sessions use for `cwd`; no trust service means untrusted (fail closed). */
export function projectTrustedFor(ctx: Pick<NshHostContext, "backend">, cwd: string): boolean {
	const trust = ctx.backend.projectTrust;
	return trust ? trust.read(cwd).trusted : false;
}

/**
 * The project a settings list is for: an absolute, existing directory (real path) or, when the
 * caller passes nothing, `fallback`. Trust is read only; nothing prompts and nothing is written.
 */
export function resolveProjectScope(
	ctx: Pick<NshHostContext, "backend">,
	raw: unknown,
	fallback: string,
): ProjectScope {
	if (raw === undefined || raw === null || raw === "") {
		return { cwd: fallback, projectTrusted: projectTrustedFor(ctx, fallback) };
	}
	if (typeof raw !== "string" || !isAbsolute(raw) || raw.includes("\0"))
		throw new NshHostError("INVALID_PATH", "Absolute project directory required");
	let cwd: string;
	try {
		cwd = realpathSync.native(raw);
	} catch {
		throw new NshHostError("INVALID_PATH", "Project directory not found");
	}
	if (!statSync(cwd).isDirectory()) throw new NshHostError("INVALID_PATH", "Project directory required");
	return { cwd, projectTrusted: projectTrustedFor(ctx, cwd) };
}
