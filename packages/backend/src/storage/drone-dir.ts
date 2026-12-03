import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createLogger } from "../log";

const log = createLogger("storage");

/**
 * Drone's private files live in `<agentDir>/drone/` (T762): the agent directory is shared with
 * plain Pi, so Pi's own files (settings, auth, models, mcp, trust, sessions) and each extension's
 * directory stay where Pi and the extension put them.
 */
export const droneDir = (agentDir: string) => join(agentDir, "drone");

/** Session sidecars (trace journals) moved out of `sessions/`. */
export const droneTracesDir = (agentDir: string) => join(droneDir(agentDir), "traces");

/** Files and directories that older versions kept at the agentDir root; they now live under `drone/`. */
export const DRONE_PRIVATE_ENTRIES = [
	"bot-approvals.json",
	"bot-runs.json",
	"bot-handoffs",
	"bot-dispatch.json",
	"channel",
	"permissions.json",
	"permission-audit.jsonl",
	"workspaces.json",
	"drone-projects.json",
	"drone-resource-briefs.json",
	"drone-memory-receipts.jsonl",
	"model-prefs.json",
	"decision-model.json",
	"decision-trail.json",
	"institutional.json",
	"p5-background-settings.json",
	"p5-spend-ledger.json",
	"compute",
	"memory",
] as const;

function sameContent(a: string, b: string): boolean {
	const left = lstatSync(a);
	const right = lstatSync(b);
	if (left.isDirectory() !== right.isDirectory()) return false;
	if (!left.isDirectory()) return readFileSync(a).equals(readFileSync(b));
	const names = readdirSync(a).sort();
	const others = readdirSync(b).sort();
	return (
		names.length === others.length &&
		names.every((name, i) => name === others[i] && sameContent(join(a, name), join(b, name)))
	);
}

/**
 * Move one entry: copy beside the target, rename into place, read back and compare, then delete the
 * source. Safe to rerun after an interruption: a finished copy that matches is only cleaned up; a
 * target that differs from the source is never overwritten and both are kept.
 */
export function moveVerified(from: string, to: string): "moved" | "absent" | "kept-both" {
	if (!existsSync(from)) return "absent";
	if (!existsSync(to)) {
		mkdirSync(dirname(to), { recursive: true });
		const staging = `${to}.migrating`;
		rmSync(staging, { recursive: true, force: true });
		cpSync(from, staging, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
		renameSync(staging, to);
	}
	if (!sameContent(from, to)) {
		log.warn("drone data migration: target differs from the old copy; both kept", { from, to });
		return "kept-both";
	}
	rmSync(from, { recursive: true, force: true });
	return "moved";
}

/**
 * First-start migration of Drone's private files into `drone/`. Runs before any store opens; a
 * failed entry keeps its old file and is logged, the next start tries again.
 */
export function migrateDronePrivateFiles(agentDir: string, extra: readonly [string, string][] = []): void {
	const pairs: [string, string][] = [
		...DRONE_PRIVATE_ENTRIES.map((name): [string, string] => [
			join(agentDir, name),
			join(droneDir(agentDir), name),
		]),
		...extra,
	];
	for (const [from, to] of pairs) {
		try {
			const result = moveVerified(from, to);
			if (result === "moved") log.info("drone data migrated", { from, to });
		} catch (error) {
			log.warn("drone data migration failed; old copy kept", { from, to, error: String(error) });
		}
	}
}
