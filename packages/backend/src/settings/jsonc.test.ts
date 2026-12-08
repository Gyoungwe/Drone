import { describe, expect, it } from "vitest";
import { stripJsonComments } from "./jsonc";

describe("stripJsonComments", () => {
	it("preserves // and /* */ inside JSON strings including URLs and escaped quotes", () => {
		const raw = `{
  // leading comment
  "baseUrl": "https://api.example.com/v1/*keep*/",
  "note": "quote \\" // not a comment",
  /* block comment */
  "ok": true
} // trailing comment without newline`;
		expect(JSON.parse(stripJsonComments(raw))).toEqual({
			baseUrl: "https://api.example.com/v1/*keep*/",
			note: 'quote " // not a comment',
			ok: true,
		});
	});
});
