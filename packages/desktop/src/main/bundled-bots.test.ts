import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { BUNDLED_BOT_DIGESTS } from "./bundled-bots-manifest";

const BOTS = resolve(import.meta.dirname, "../../resources/bots");
const MANIFEST = resolve(import.meta.dirname, "bundled-bots-manifest.ts");

function actualDigests(): Record<string, string> {
	return Object.fromEntries(
		readdirSync(BOTS)
			.filter((name) => name.endsWith(".md"))
			.sort()
			.map((name) => [
				name,
				createHash("sha256")
					.update(readFileSync(join(BOTS, name), "utf8").replace(/\r\n/g, "\n"))
					.digest("hex"),
			]),
	);
}

it("keeps the compiled bundled bot manifest in step with resources/bots", () => {
	const actual = actualDigests();
	if (process.env.UPDATE_BUNDLED_BOTS === "1") {
		const head = readFileSync(MANIFEST, "utf8").split("export const")[0] ?? "";
		const rows = Object.entries(actual).map(([name, digest]) => `\t${JSON.stringify(name)}: "${digest}",`);
		writeFileSync(
			MANIFEST,
			`${head}export const BUNDLED_BOT_DIGESTS: Readonly<Record<string, string>> = {\n${rows.join("\n")}\n};\n`,
		);
		return;
	}
	expect(BUNDLED_BOT_DIGESTS, "run with UPDATE_BUNDLED_BOTS=1 after changing resources/bots").toEqual(actual);
	expect(Object.keys(actual)).toEqual([
		"analysis.md",
		"knowledge.md",
		"literature.md",
		"main.md",
		"review.md",
	]);
});
