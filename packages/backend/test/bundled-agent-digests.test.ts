import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const CLI_PATH = resolve(import.meta.dirname, "../src/nsh-host/cli.ts");
const AGENTS_DIR = resolve(import.meta.dirname, "../../harness/agents");

it("pins every bundled agent digest in cli.ts to the real SHA-256 of packages/harness/agents", () => {
	const source = readFileSync(CLI_PATH, "utf8");
	const blockMatch = /const botDigests:[\s\S]*?=\s*\{([\s\S]*?)\};/.exec(source);
	expect(blockMatch?.[1]).toBeTruthy();

	const entries = [...(blockMatch?.[1] ?? "").matchAll(/"([^"]+\.md)"\s*:\s*"([0-9a-f]{64})"/g)];
	expect(entries.length).toBeGreaterThanOrEqual(5);

	for (const [, name, expectedHex] of entries) {
		if (!name || !expectedHex) continue;
		const actualHex = createHash("sha256")
			.update(readFileSync(resolve(AGENTS_DIR, name)))
			.digest("hex");
		expect(actualHex, `botDigests["${name}"] is out of sync with packages/harness/agents/${name}`).toBe(
			expectedHex,
		);
	}
});
