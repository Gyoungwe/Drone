import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type BundledBots, bundledDigest } from "../../src/bots/catalog";

const HARNESS_DIR = resolve(import.meta.dirname, "../../../harness");
/** The shipped bot definitions with a manifest computed from packages/harness/{agents,skills}. */
export const SHIPPED_BOTS_DIR = join(HARNESS_DIR, "agents");

export function manifestFor(dir: string, skillsDir = join(HARNESS_DIR, "skills")): Record<string, string> {
	const agents = readdirSync(dir)
		.filter((name) => name.endsWith(".md"))
		.map((name) => [name, join(dir, name)] as const);
	const playbooks = existsSync(skillsDir)
		? readdirSync(skillsDir).map(
				(name) => [`playbooks/${name}/SKILL.md`, join(skillsDir, name, "SKILL.md")] as const,
			)
		: [];
	return Object.fromEntries(
		[...agents, ...playbooks].map(([name, file]) => [name, bundledDigest(readFileSync(file, "utf8"))]),
	);
}

export const SHIPPED_BOTS: BundledBots = { dir: SHIPPED_BOTS_DIR, digests: manifestFor(SHIPPED_BOTS_DIR) };
