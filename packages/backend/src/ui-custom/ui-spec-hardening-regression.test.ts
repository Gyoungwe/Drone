import type { UiSpecV1 } from "@gyoungwe/drone-contracts";
import { describe, expect, it } from "vitest";
import { autoFixUiSpec, exportUiViewBundle } from "./ui-spec-autofix";
import { validateUiSpecV1 } from "./ui-spec-schema";

function baseSpec(overrides: Partial<UiSpecV1> = {}): UiSpecV1 {
	return {
		schemaVersion: 1,
		id: "hardening-reg",
		title: "Hardening Regression",
		mounts: ["inline"],
		root: "root",
		elements: { root: { type: "Text", props: { content: "Safe" } } },
		...overrides,
	};
}

describe("Security review regressions: skill args & orphan top-level keys", () => {
	it("blocks flag-value and quoted path traversal/absolute paths in run_skill args while allowing benign flags", () => {
		for (const badArgs of [
			"--input=/etc/passwd",
			"--file=../.env",
			"--dir=~/secret",
			'"/etc/passwd"',
			"'../.env'",
			'--input="/etc/passwd"',
			'--out="C:/Windows/win.ini"',
			'--input="/etc/my file"',
			'"--file=../.env"',
			"--cfg=.pi/auth.json",
		]) {
			const spec = baseSpec({
				elements: { root: { type: "Button", props: { label: "Run", actionId: "a1" } } },
				actions: { a1: { kind: "run_skill", skillSlug: "bio-qc", args: badArgs } },
			});
			expect(() => validateUiSpecV1(spec), badArgs).toThrow();
		}

		const benign = baseSpec({
			elements: { root: { type: "Button", props: { label: "Run", actionId: "a1" } } },
			actions: {
				a1: {
					kind: "run_skill",
					skillSlug: "bio-qc",
					args: '--outdir=results/deg --padj=0.05 --label="Treated vs Ctrl"',
				},
			},
		});
		expect(() => validateUiSpecV1(benign)).not.toThrow();
	});
});

describe("Security review regressions: table row keys, https URL paths & orphan top-level keys", () => {
	it("scrubs undeclared sensitive keys on Table rows and preserves https:// URLs containing /home/ or /var/", () => {
		const spec = baseSpec({
			elements: {
				root: {
					type: "Stack",
					props: { direction: "column", gap: "md" },
					children: ["tbl", "link1", "link2", "txt"],
				},
				tbl: {
					type: "Table",
					props: {
						columns: [{ key: "sample", label: "Sample" }],
						rows: [
							{
								sample: "S1",
								secret_token: "undeclared-row-secret-123",
								api_key: "undeclared-api-key-456",
								note: "ok",
							},
						],
					},
				},
				link1: { type: "Link", props: { label: "Home Docs", href: "https://example.org/home/docs" } },
				link2: { type: "Link", props: { label: "Var API", href: "https://portal.lab.org/var/status" } },
				txt: {
					type: "Text",
					props: {
						content:
							"Docs at https://example.org/home/guide and https://portal.lab.org/var/v1 but local /home/alice/secret.tsv and /var/log/private.log",
					},
				},
			},
		});
		const exported = exportUiViewBundle(spec);
		expect(exported.json).not.toContain("undeclared-row-secret-123");
		expect(exported.json).not.toContain("undeclared-api-key-456");
		expect(exported.json).not.toContain("/home/alice/secret.tsv");
		expect(exported.json).not.toContain("/var/log/private.log");
		expect(exported.bundle.spec.elements.link1).toMatchObject({
			type: "Link",
			props: { href: "https://example.org/home/docs" },
		});
		expect(exported.bundle.spec.elements.link2).toMatchObject({
			type: "Link",
			props: { href: "https://portal.lab.org/var/status" },
		});
		expect(exported.json).toContain("https://example.org/home/guide");
		expect(exported.json).toContain("https://portal.lab.org/var/v1");
	});

	it("rejects unknown top-level keys on orphan elements in autoFixUiSpec instead of pruning them", () => {
		const wrap = (orphan: Record<string, unknown>) => ({
			schemaVersion: 1,
			id: "orphan-top-key",
			title: "Orphan Top Key",
			mounts: ["inline"],
			root: "r",
			elements: {
				r: { type: "Text", props: { content: "ok" } },
				orphan_el: orphan,
			},
		});
		for (const badOrphan of [
			{ type: "Text", props: { content: "ok" }, evilTop: "payload" },
			{ type: "Text", props: { content: "ok" }, onClick: "alert(1)" },
			{ type: "Text", props: { content: "ok" }, children: ["r"] },
			{ type: "Stack", props: { direction: "column" }, extraTop: 123 },
		]) {
			expect(() => autoFixUiSpec(wrap(badOrphan))).toThrow(/top-level key/i);
		}
	});
});
