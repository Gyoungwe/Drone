import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("keeps optional inference assets out of desktop resources", () => {
	const config = readFileSync(new URL("../../electron-builder.yml", import.meta.url), "utf8");
	expect(config).not.toMatch(/laya-worker|@huggingface\/tokenizers/);
});
