import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BundledBots } from "../../src/bots/catalog";
import { bundledDigest } from "../../src/bots/identity";

/** The shipped bot definitions with a manifest computed from the files (the desktop compiles the same one). */
export const SHIPPED_BOTS_DIR = resolve(import.meta.dirname, "../../../desktop/resources/bots");

export function manifestFor(dir: string): Record<string, string> {
	const playbooks = existsSync(join(dir, "playbooks"))
		? readdirSync(join(dir, "playbooks")).map((name) => `playbooks/${name}/SKILL.md`)
		: [];
	return Object.fromEntries(
		[...readdirSync(dir).filter((name) => name.endsWith(".md")), ...playbooks].map((name) => [
			name,
			bundledDigest(readFileSync(join(dir, name), "utf8")),
		]),
	);
}

export const SHIPPED_BOTS: BundledBots = { dir: SHIPPED_BOTS_DIR, digests: manifestFor(SHIPPED_BOTS_DIR) };
