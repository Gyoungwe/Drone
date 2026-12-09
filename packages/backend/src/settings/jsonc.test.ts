import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { jsonStoreFor, parseJsoncObject, readJsonFile, stripJsonComments } from "./jsonc";

describe("stripJsonComments & parseJsoncObject", () => {
	const tempDirs: string[] = [];
	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
	});

	it("preserves // and /* */ and */* inside JSON strings including URLs and escaped quotes", () => {
		const raw = `{
  // leading comment
  "baseUrl": "https://api.example.com/v1/*keep*/",
  "accept": "*/*",
  "note": "quote \\" // not a comment",
  /* block comment */
  "ok": true
} // trailing comment without newline`;
		expect(parseJsoncObject(raw)).toEqual({
			baseUrl: "https://api.example.com/v1/*keep*/",
			accept: "*/*",
			note: 'quote " // not a comment',
			ok: true,
		});
	});

	it("strips leading UTF-8 BOM before scanning and parsing", () => {
		const raw = `\uFEFF// BOM comment\n{"provider": "openai", "accept": "*/*"}`;
		expect(stripJsonComments(raw).startsWith("\uFEFF")).toBe(false);
		expect(parseJsoncObject(raw)).toEqual({ provider: "openai", accept: "*/*" });
	});

	it("rejects non-object top-level JSON values (null, arrays, primitives)", () => {
		for (const bad of ["null", "[]", "[1, 2]", '"hello"', "42", "true"]) {
			expect(() => parseJsoncObject(bad)).toThrow(SyntaxError);
		}
	});

	it("jsonStoreFor falls back to {} on read and refuses update on non-object JSON files", async () => {
		const dir = await mkdtemp(join(tmpdir(), "drone-jsonc-"));
		tempDirs.push(dir);
		const filePath = join(dir, "models.json");
		await writeFile(filePath, "[]", "utf8");

		expect(await readJsonFile(filePath)).toEqual({});
		await expect(jsonStoreFor(filePath).update((draft) => ({ ...draft, added: true }))).rejects.toThrow();
	});
});
