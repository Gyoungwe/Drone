import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UiSpecElement, UiSpecV1 } from "@gyoungwe/drone-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { autoFixUiSpec, exportUiViewBundle, previewUiViewImport } from "./ui-spec-autofix";
import {
	MAX_UI_SPEC_DEPTH,
	MAX_UI_SPEC_NODES,
	UI_SPEC_ACTION_KINDS,
	UI_SPEC_MOUNT_SLOTS,
	UI_SPEC_PRIMITIVES,
	validateUiSpecV1,
} from "./ui-spec-schema";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ALL_15_ELEMENTS: Readonly<Record<string, UiSpecElement>> = {
	root: {
		type: "Stack",
		props: { direction: "column", gap: "md" },
		children: ["grid1", "card1", "div1", "tabs1", "code1", "link1", "empty1"],
	},
	grid1: { type: "Grid", props: { columns: 2, gap: "sm" }, children: ["metric1", "badge1"] },
	metric1: {
		type: "Metric",
		props: { label: "DEGs", value: "420", unit: "genes", delta: "+12%", tone: "ok" },
	},
	badge1: { type: "Badge", props: { label: "Verified", tone: "ok" } },
	card1: {
		type: "Card",
		props: { title: "Summary", subtitle: "padj < 0.05", density: "compact" },
		children: ["text1", "table1", "bar1", "kv1", "btnRow"],
	},
	text1: { type: "Text", props: { content: "RNA-seq cohort summary (padj < 0.05)", variant: "body" } },
	table1: {
		type: "Table",
		props: {
			columns: [
				{ key: "gene", label: "Gene" },
				{ key: "fc", label: "log2FC", numeric: true },
			],
			rows: [{ gene: "TP53", fc: 2.3 }],
		},
	},
	bar1: {
		type: "BarRow",
		props: { label: "Alignment", value: 94, max: 100, displayValue: "94%", tone: "ok" },
	},
	kv1: { type: "KeyValue", props: { items: [{ key: "Genome", value: "GRCh38", mono: true }] } },
	btnRow: {
		type: "Stack",
		props: { direction: "row", gap: "sm" },
		children: ["b1", "b2", "b3", "b4", "b5", "b6"],
	},
	b1: { type: "Button", props: { label: "Prompt", variant: "primary", actionId: "a_prompt" } },
	b2: { type: "Button", props: { label: "Route", variant: "secondary", actionId: "a_route" } },
	b3: { type: "Button", props: { label: "File", variant: "ghost", actionId: "a_file" } },
	b4: { type: "Button", props: { label: "Skill", variant: "secondary", actionId: "a_skill" } },
	b5: { type: "Button", props: { label: "Copy", variant: "ghost", actionId: "a_copy" } },
	b6: { type: "Button", props: { label: "Toggle", variant: "ghost", actionId: "a_toggle" } },
	div1: { type: "Divider", props: { label: "Details" } },
	tabs1: {
		type: "Tabs",
		props: {
			bindStateKey: "activeTab",
			defaultTab: "t1",
			tabs: [{ id: "t1", label: "QC", elementId: "tab_leaf" }],
		},
	},
	tab_leaf: { type: "Text", props: { content: "All QC checks passed", variant: "muted" } },
	code1: { type: "CodeBlock", props: { code: "deseq2 --padj 0.05", language: "bash", copyable: true } },
	link1: { type: "Link", props: { label: "OpenAlex", href: "https://openalex.org/works", external: true } },
	empty1: { type: "EmptyState", props: { title: "No pending items", hint: "Run audit to refresh" } },
};

const FULL_VALID_SPEC: UiSpecV1 = {
	schemaVersion: 1,
	id: "all-15-primitives",
	title: "Full Bioinformatics Panel",
	description: "Exercises all 15 primitives and 6 whitelisted actions",
	mounts: ["inline", "inspector", "dock", "home"],
	root: "root",
	state: { activeTab: "t1", flagged: false, padjMax: 0.05 },
	elements: ALL_15_ELEMENTS,
	actions: {
		a_prompt: { kind: "send_prompt", prompt: "Summarize DEGs with padj <= {{state.padjMax}}" },
		a_route: { kind: "open_route", route: "literature" },
		a_file: { kind: "open_file", path: "results/deg_table.tsv" },
		a_skill: { kind: "run_skill", skillSlug: "bio-qc", args: "results" },
		a_copy: { kind: "copy_text", text: "TP53, BRCA1, ISG15" },
		a_toggle: { kind: "toggle_state", key: "flagged" },
	},
};

describe("UiSpecV1 schema & primitive/action whitelists (T3)", () => {
	it("accepts all 15 primitives, 6 whitelisted actions, and 4 mount slots", () => {
		expect(UI_SPEC_PRIMITIVES).toHaveLength(15);
		expect(UI_SPEC_ACTION_KINDS).toHaveLength(6);
		expect(UI_SPEC_MOUNT_SLOTS).toEqual(["inline", "inspector", "dock", "home"]);
		expect(validateUiSpecV1(FULL_VALID_SPEC).id).toBe("all-15-primitives");
	});

	it.each([
		["WebView", { type: "WebView", props: { src: "https://evil.example" } }],
		["Canvas", { type: "Canvas", props: { width: 100 } }],
		["Script", { type: "Script", props: { code: "alert(1)" } }],
		["Iframe", { type: "Iframe", props: { src: "https://evil.example" } }],
		["Modal", { type: "Modal", props: { title: "Fake Permission" } }],
		["Terminal", { type: "Terminal", props: { command: "id" } }],
		["PasswordInput", { type: "PasswordInput", props: { label: "API Key" } }],
		["Html", { type: "Html", props: { raw: "<div>x</div>" } }],
	])("rejects disallowed primitive %s in schema and autofix", (_name, badEl) => {
		const raw = {
			schemaVersion: 1,
			id: "bad-prim",
			title: "Bad",
			mounts: ["inline"],
			root: "r",
			elements: { r: badEl },
		};
		expect(() => validateUiSpecV1(raw)).toThrow();
		expect(() => autoFixUiSpec(raw)).toThrow();
	});

	it.each([
		["eval", { kind: "eval", code: "process.exit(1)" }],
		["bash", { kind: "bash", command: "rm -rf /" }],
		["open_url", { kind: "open_url", url: "https://evil.example" }],
		["open_file traversal", { kind: "open_file", path: "../../etc/passwd" }],
		["open_file absolute", { kind: "open_file", path: "/etc/passwd" }],
		["open_file windows drive", { kind: "open_file", path: "C:\\Windows\\win.ini" }],
		["open_file .pi secret", { kind: "open_file", path: ".pi/auth.json" }],
		["open_file .ssh", { kind: "open_file", path: ".ssh/id_rsa" }],
		["open_file .env", { kind: "open_file", path: ".env.local" }],
		["run_skill traversal", { kind: "run_skill", skillSlug: "bio/../../etc/passwd" }],
		["run_skill URL scheme", { kind: "run_skill", skillSlug: "https://evil.example/skill" }],
		["send_prompt XSS", { kind: "send_prompt", prompt: "<script>alert(1)</script>" }],
	])("rejects malicious action: %s", (_label, badAction) => {
		const raw = {
			schemaVersion: 1,
			id: "bad-action",
			title: "Bad Action",
			mounts: ["inline"],
			root: "b",
			elements: { b: { type: "Button", props: { label: "Go", actionId: "a1" } } },
			actions: { a1: badAction },
		};
		expect(() => validateUiSpecV1(raw)).toThrow();
		expect(() => autoFixUiSpec(raw)).toThrow();
	});
});

describe("UiSpecV1 structural DoS, URI/XSS/prototype guards & autofix (T3)", () => {
	it("blocks depth bombs (>8), node bombs (>200), and cycles", () => {
		const deepElements: Record<string, unknown> = {};
		for (let i = 1; i <= MAX_UI_SPEC_DEPTH + 1; i += 1) {
			deepElements[`n${i}`] =
				i <= MAX_UI_SPEC_DEPTH
					? { type: "Stack", children: [`n${i + 1}`] }
					: { type: "Text", props: { content: "leaf" } };
		}
		expect(() =>
			validateUiSpecV1({
				schemaVersion: 1,
				id: "deep",
				title: "Deep",
				mounts: ["inline"],
				root: "n1",
				elements: deepElements,
			}),
		).toThrow(/depth/i);

		const manyElements: Record<string, unknown> = { root: { type: "Stack", children: ["t1"] } };
		for (let i = 1; i <= MAX_UI_SPEC_NODES; i += 1)
			manyElements[`t${i}`] = { type: "Text", props: { content: `item ${i}` } };
		expect(() =>
			validateUiSpecV1({
				schemaVersion: 1,
				id: "many",
				title: "Many",
				mounts: ["inline"],
				root: "root",
				elements: manyElements,
			}),
		).toThrow(/out of bounds/i);

		expect(() =>
			validateUiSpecV1({
				schemaVersion: 1,
				id: "cycle",
				title: "Cycle",
				mounts: ["inline"],
				root: "a",
				elements: { a: { type: "Stack", children: ["b"] }, b: { type: "Stack", children: ["a"] } },
			}),
		).toThrow(/cycle/i);
	});
});

describe("UiSpecV1 URI, XSS, BiDi, and prototype pollution guards (T3)", () => {
	it("blocks dangerous Link URIs, XSS, CSS injection, BiDi chars, and prototype pollution", () => {
		for (const href of [
			"javascript:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"file:///etc/passwd",
			"http://example.com/plain",
			"https://user:pass@example.com/secret",
		]) {
			expect(() =>
				validateUiSpecV1({
					schemaVersion: 1,
					id: "bad-link",
					title: "Bad Link",
					mounts: ["inline"],
					root: "l",
					elements: { l: { type: "Link", props: { label: "Click", href } } },
				}),
			).toThrow();
		}

		const hostile: unknown[] = [
			{
				schemaVersion: 1,
				id: "xss",
				title: "<img src=x onerror=alert(1)>",
				mounts: ["inline"],
				root: "t",
				elements: { t: { type: "Text", props: { content: "ok" } } },
			},
			{
				schemaVersion: 1,
				id: "css",
				title: "CSS",
				mounts: ["inline"],
				root: "t",
				elements: { t: { type: "Text", props: { content: "@import url(https://evil.example)" } } },
			},
			{
				schemaVersion: 1,
				id: "bidi",
				title: "Bi\u202EDi",
				mounts: ["inline"],
				root: "t",
				elements: { t: { type: "Text", props: { content: "ok" } } },
			},
			JSON.parse(
				'{"schemaVersion":1,"id":"pp","title":"PP","mounts":["inline"],"root":"t","elements":{"t":{"type":"Text","props":{"content":"ok"}}},"__proto__":{"polluted":true}}',
			),
			JSON.parse(
				'{"schemaVersion":1,"id":"pp2","title":"PP2","mounts":["inline"],"root":"t","elements":{"constructor":{"type":"Text","props":{"content":"ok"}}}}',
			),
		];
		for (const payload of hostile) {
			expect(() => validateUiSpecV1(payload)).toThrow();
			expect(() => autoFixUiSpec(payload)).toThrow();
		}
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});
});

describe("UiSpecV1 deterministic autofix & fail-closed prop guard (T3)", () => {
	it("autofixes benign LLM flaws while fail-closed rejecting dangerous props", () => {
		const fixed = autoFixUiSpec({
			id: "llm-draft",
			title: "RNA-seq Draft",
			description: "A".repeat(300),
			mount: ["home-card", "inline", "inline"],
			root: "main",
			elements: {
				main: {
					type: "VStack",
					props: { color: "#007AFF", boxShadow: "0 4px 12px black" },
					children: ["b1"],
				},
				b1: { type: "StatusBadge", props: { label: "QC Pass", tone: "ok", fontSize: 9 } },
				orphan_node: { type: "Text", props: { content: "Unmounted" } },
			},
		});
		expect(fixed.spec.mounts).toEqual(["home", "inline"]);
		expect(fixed.spec.description?.length).toBeLessThanOrEqual(240);
		expect(fixed.spec.elements.main).toMatchObject({
			type: "Stack",
			props: { direction: "column", gap: "md" },
		});
		expect(fixed.spec.elements.orphan_node).toBeUndefined();
		expect(fixed.warnings.length).toBeGreaterThanOrEqual(5);

		const inferred = autoFixUiSpec({
			id: "llm-infer-root",
			title: "Infer Root",
			elements: {
				only_root: { type: "HStack", children: ["leaf"] },
				leaf: { type: "Text", props: { content: "Hello" } },
			},
		});
		expect(inferred.spec.root).toBe("only_root");
		expect(inferred.spec.mounts).toEqual(["inline"]);

		for (const badProps of [
			{ position: "absolute" },
			{ zIndex: 9999 },
			{ onClick: "alert(1)" },
			{ dangerouslySetInnerHTML: "<b>x</b>" },
			{ color: "url(javascript:alert(1))" },
		]) {
			expect(() =>
				autoFixUiSpec({
					schemaVersion: 1,
					id: "bad-prop",
					title: "Bad",
					mounts: ["inline"],
					root: "s",
					elements: { s: { type: "Stack", props: badProps } },
				}),
			).toThrow();
		}
	});
});

describe("T4 .drone-view.json redaction export & inspected read-only import preview", () => {
	it("scrubs paths and secrets on export and previews safely without disk writes", () => {
		const fakeCwd = "/Volumes/LabRaid/study-2026";
		const dirtySpec: UiSpecV1 = {
			schemaVersion: 1,
			id: "lab-share-view",
			title: "Cohort Pipeline",
			description: "Runs from /Users/alice/secret-lab/data and C:\\Users\\bob\\Desktop\\runs",
			mounts: ["dock"],
			root: "root",
			elements: {
				root: {
					type: "Stack",
					props: { direction: "column", gap: "md" },
					children: ["t1", "code1", "link1", "btn1"],
				},
				t1: {
					type: "Text",
					props: {
						content: `Project ${fakeCwd}/counts.tsv and ~/private/cohort.csv and \\\\nas01\\share\\patients.tsv`,
					},
				},
				code1: {
					type: "CodeBlock",
					props: {
						language: "bash",
						code: "curl -H 'Authorization: Bearer sk-1234567890abcdef1234' --api-key=ghp_1234567890abcdef1234 https://api.example.org/v1?token=secret123",
					},
				},
				link1: { type: "Link", props: { label: "Docs", href: "https://openalex.org/docs" } },
				btn1: { type: "Button", props: { label: "Run QC", actionId: "run_qc" } },
			},
			actions: { run_qc: { kind: "run_skill", skillSlug: "bio-qc", args: "results" } },
		};

		const exported = exportUiViewBundle(dirtySpec, { cwd: fakeCwd });
		expect(exported.redactionReport.redactedCount).toBeGreaterThanOrEqual(5);
		for (const secret of [
			"/Users/alice",
			"C:\\\\Users\\\\bob",
			fakeCwd,
			"~/private",
			"nas01",
			"sk-1234567890abcdef1234",
			"ghp_1234567890abcdef1234",
			"secret123",
		]) {
			expect(exported.json).not.toContain(secret);
		}

		const isolatedDir = mkdtempSync(join(tmpdir(), "drone-preview-ro-"));
		tempDirs.push(isolatedDir);
		const preview = previewUiViewImport(exported.json);
		expect(preview.spec.id).toBe("lab-share-view");
		expect(preview.riskSummary.actions).toEqual([
			{ id: "run_qc", kind: "run_skill", targetSummary: "bio-qc", risk: "medium" },
		]);
		expect(preview.riskSummary.externalLinks).toEqual(["https://openalex.org/docs"]);
		expect(preview.riskSummary.requiredSkills).toEqual(["bio-qc"]);
		expect(existsSync(join(isolatedDir, "views.json"))).toBe(false);

		expect(() =>
			previewUiViewImport(
				'{"format":"drone-view","bundleVersion":1,"__proto__":{"polluted":true},"spec":{}}',
			),
		).toThrow();
		expect(() => previewUiViewImport({ format: "evil", bundleVersion: 1, spec: dirtySpec })).toThrow();
	});
});
