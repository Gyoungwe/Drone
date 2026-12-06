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
import { basename, dirname, join } from "node:path";
import { createLogger } from "../log";
import { sessionSidecarDir } from "../session/intent-journal";

const log = createLogger("storage");

/**
 * Drone's private files live in `<agentDir>/drone/` (T762): the agent directory is shared with
 * plain Pi, so Pi's own files (settings, auth, models, mcp, trust, sessions) and each extension's
 * directory stay where Pi and the extension put them.
 */
export const droneDir = (agentDir: string) => join(agentDir, "drone");

const subdirs = (dir: string) =>
	existsSync(dir)
		? readdirSync(dir, { withFileTypes: true })
				.filter((e) => e.isDirectory())
				.map((e) => e.name)
		: [];

/** Old sidecars in `sessions[-subagents]/<project>/`: `traces/`, `.intents.jsonl`, and `.inbox.json`. */
function sidecarPairs(agentDir: string): [string, string][] {
	return ["sessions", "sessions-subagents"].flatMap((root) =>
		subdirs(join(agentDir, root)).flatMap((project) => {
			const dir = join(agentDir, root, project);
			const target = sessionSidecarDir(dir);
			const traces = existsSync(join(dir, "traces")) ? readdirSync(join(dir, "traces")) : [];
			const sidecars = readdirSync(dir).filter(
				(name) => name.endsWith(".intents.jsonl") || name.endsWith(".inbox.json"),
			);
			return [
				...traces.map((name): [string, string] => [join(dir, "traces", name), join(target, name)]),
				...sidecars.map((name): [string, string] => [join(dir, name), join(target, name)]),
			];
		}),
	);
}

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

/** `memory/global` is pi-core's 0.x memory: pi-core copies it into `pi-core/memory`, so it stays put. */
const PI_CORE_LEGACY_MEMORY = "global";

/** An earlier T762 build moved all of `memory/` into `drone/`; put pi-core's `global` back first. */
function restoredPiCoreMemory(agentDir: string): [string, string] {
	return [
		join(droneDir(agentDir), "memory", PI_CORE_LEGACY_MEMORY),
		join(agentDir, "memory", PI_CORE_LEGACY_MEMORY),
	];
}

function privateEntryPairs(agentDir: string, name: string): [string, string][] {
	const from = join(agentDir, name);
	const to = join(droneDir(agentDir), name);
	if (name !== "memory" || !existsSync(from) || !lstatSync(from).isDirectory()) return [[from, to]];
	return readdirSync(from)
		.filter((child) => child !== PI_CORE_LEGACY_MEMORY && child !== `${PI_CORE_LEGACY_MEMORY}.migrating`)
		.map((child): [string, string] => [join(from, child), join(to, child)]);
}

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

/** Files under `drone/` that a package now owns under its own name (T770: the harness's resource briefs). */
export const RENAMED_DRONE_ENTRIES = [["drone-resource-briefs.json", "resource-briefs.json"]] as const;

/**
 * First-start migration of Drone's private files into `drone/`. Runs before any store opens; a
 * failed entry keeps its old file and is logged, the next start tries again.
 */
export function migrateDronePrivateFiles(agentDir: string): void {
	const restore = restoredPiCoreMemory(agentDir);
	try {
		if (moveVerified(...restore) === "moved")
			log.info("pi-core memory restored", { from: restore[0], to: restore[1] });
	} catch (error) {
		log.warn("pi-core memory restore failed; drone copy kept", { from: restore[0], error: String(error) });
	}
	const pairs: [string, string][] = [
		...DRONE_PRIVATE_ENTRIES.flatMap((name) => privateEntryPairs(agentDir, name)),
		...RENAMED_DRONE_ENTRIES.map(([from, to]): [string, string] => [
			join(droneDir(agentDir), from),
			join(droneDir(agentDir), to),
		]),
		...sidecarPairs(agentDir),
	];
	for (const [from, to] of pairs) {
		try {
			const result = moveVerified(from, to);
			if (result === "moved") log.info("drone data migrated", { from, to });
		} catch (error) {
			log.warn("drone data migration failed; old copy kept", { from, to, error: String(error) });
		}
	}
	for (const [from] of pairs) {
		const dir = dirname(from);
		const emptied = basename(dir) === "traces" || dir === join(agentDir, "memory");
		if (emptied && existsSync(dir) && readdirSync(dir).length === 0) rmSync(dir, { recursive: true });
	}
}
