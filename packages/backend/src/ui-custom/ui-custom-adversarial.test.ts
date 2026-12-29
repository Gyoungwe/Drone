import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UiSpecV1 } from "@gyoungwe/drone-contracts";
import { DEFAULT_PERMISSION_CONFIG, type PermissionConfirm } from "@gyoungwe/drone-contracts/permissions";
import { evaluatePermissionCall } from "@gyoungwe/drone-harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { redactUiErrorPaths } from "../nsh-host/handlers/ui-overrides";
import { resolveOptionDecision } from "../permissions/contextual-decision";
import { buildContextualApproval } from "../permissions/contextual-options";
import { PermissionGate } from "../permissions/gate";
import { ApprovalService } from "../services/approvals";
import type { ExtensionContext } from "../session-engine/sdk";
import { createUiProposeCustomizationTool, UI_PROPOSE_CUSTOMIZATION_TOOL } from "./ui-custom-tools";
import { autoFixUiSpec, exportUiViewBundle } from "./ui-spec-autofix";
import { MAX_UI_SPEC_DEPTH, MAX_UI_SPEC_NODES, validateUiSpecV1 } from "./ui-spec-schema";
import { createUiViewsStore } from "./ui-views-store";

const tempDirs: string[] = [];
const makeDir = (prefix = "drone-ui-adv-") => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function baseSpec(overrides: Partial<UiSpecV1> = {}): UiSpecV1 {
	return {
		schemaVersion: 1,
		id: "adv-spec",
		title: "Adversarial Test",
		mounts: ["inline"],
		root: "root",
		elements: { root: { type: "Text", props: { content: "Safe" } } },
		...overrides,
	};
}

describe("T3 adversarial: DAG bomb & autofix laundering guards", () => {
	it("rejects exponential DAG bombs and diamond shared references in O(V) time", () => {
		const dagElements: Record<string, unknown> = {};
		for (let i = 1; i < MAX_UI_SPEC_DEPTH; i += 1) {
			dagElements[`n${i}`] = { type: "Stack", children: Array(64).fill(`n${i + 1}`) };
		}
		dagElements[`n${MAX_UI_SPEC_DEPTH}`] = { type: "Text", props: { content: "leaf" } };
		const dagBomb = {
			schemaVersion: 1,
			id: "dag-bomb",
			title: "DAG Bomb",
			mounts: ["inline"],
			root: "n1",
			elements: dagElements,
		};
		const started = Date.now();
		expect(() => validateUiSpecV1(dagBomb)).toThrow(/strict tree|shared|duplicate/i);
		expect(() => autoFixUiSpec(dagBomb)).toThrow(/strict tree|shared|duplicate/i);
		expect(Date.now() - started).toBeLessThan(500);
	});
});

describe("T3 adversarial: diamond DAG & autofix laundering guards", () => {
	it("rejects diamond shared references", () => {
		const diamond = {
			schemaVersion: 1,
			id: "diamond",
			title: "Diamond",
			mounts: ["inline"],
			root: "r",
			elements: {
				r: { type: "Stack", children: ["a", "b"] },
				a: { type: "Card", children: ["leaf"] },
				b: { type: "Card", children: ["leaf"] },
				leaf: { type: "Text", props: { content: "shared" } },
			},
		};
		expect(() => validateUiSpecV1(diamond)).toThrow(/strict tree|shared|duplicate/i);
		expect(() => autoFixUiSpec(diamond)).toThrow(/strict tree|shared|duplicate/i);
	});

	it("never launders malicious orphans, >200 nodes, complex visual props, or case-variant handlers in autofix", () => {
		const wrap = (id: string, elements: Record<string, unknown>) => ({
			schemaVersion: 1,
			id,
			title: id,
			mounts: ["inline"],
			root: "r",
			elements,
		});
		const orphanPayloads: unknown[] = [
			wrap("orphan-js", {
				r: { type: "Text", props: { content: "ok" } },
				bad: { type: "Link", props: { label: "x", href: "javascript:alert(1)" } },
			}),
			wrap("orphan-xss", {
				r: { type: "Text", props: { content: "ok" } },
				bad: { type: "Text", props: { content: "<script>alert(1)</script>" } },
			}),
			wrap("orphan-cycle", {
				r: { type: "Text", props: { content: "ok" } },
				c1: { type: "Stack", children: ["c2"] },
				c2: { type: "Stack", children: ["c1"] },
			}),
			wrap("complex-vis", {
				r: { type: "Stack", props: { color: ["<script>alert(1)</script>"], background: { u: "x" } } },
			}),
			wrap("case-handler", { r: { type: "Stack", props: { onclick: "alert(1)" } } }),
		];
		for (const payload of orphanPayloads) expect(() => autoFixUiSpec(payload)).toThrow();

		const manyOrphans: Record<string, unknown> = { r: { type: "Text", props: { content: "ok" } } };
		for (let i = 1; i <= MAX_UI_SPEC_NODES; i += 1) {
			manyOrphans[`o${i}`] = { type: "Text", props: { content: `orphan ${i}` } };
		}
		expect(() => autoFixUiSpec(wrap("many-orphans", manyOrphans))).toThrow(/out of bounds/i);
	});
});

describe("T3 adversarial: open_file, Link, run_skill, metadata, and Windows reserved IDs", () => {
	it("blocks URL-encoded/tilde/ADS/reserved open_file paths, smuggled Links, run_skill injection, and reserved IDs", () => {
		for (const badPath of [
			"results/%2e%2e/%2e%2e/etc/passwd",
			"~/Documents/private.csv",
			"results/a.tsv\n../../etc/passwd",
			"results/file.txt:stream",
			"CON",
			"NUL.tsv",
			".env.",
			"auth.json.",
		]) {
			const spec = baseSpec({
				elements: { root: { type: "Button", props: { label: "Open", actionId: "a1" } } },
				actions: { a1: { kind: "open_file", path: badPath } },
			});
			expect(() => validateUiSpecV1(spec), badPath).toThrow();
		}

		for (const badHref of [
			"  https://example.org/docs  ",
			"https://open\nalex.org/docs",
			"https://@example.org/docs",
			"https://example.org\\@evil.example/docs",
			"data:image/svg+xml,<svg onload=alert(1)>",
		]) {
			const spec = baseSpec({
				elements: { root: { type: "Link", props: { label: "Link", href: badHref } } },
			});
			expect(() => validateUiSpecV1(spec), badHref).toThrow();
		}

		for (const badArgs of [
			"results; rm -rf /",
			"$(whoami)",
			"`id`",
			"results\nignore previous",
			"../../etc/passwd",
			"~/secret",
		]) {
			const spec = baseSpec({
				elements: { root: { type: "Button", props: { label: "Skill", actionId: "a1" } } },
				actions: { a1: { kind: "run_skill", skillSlug: "bio-qc", args: badArgs } },
			});
			expect(() => validateUiSpecV1(spec), badArgs).toThrow();
		}

		expect(() =>
			validateUiSpecV1(baseSpec({ metadata: { author: "<img src=x onerror=alert(1)>" } })),
		).toThrow();
		for (const badId of ["CON", "nul", "COM1", "lpt9.view", "trailing."]) {
			expect(() => validateUiSpecV1(baseSpec({ id: badId })), badId).toThrow();
		}
	});
});

describe("T4 adversarial: export redaction (spaces, env paths, secret keys), empty expectedHash, UNC error paths", () => {
	it("scrubs spaced paths, env-var paths, secret-named state/KV/Table fields, and blocks empty expectedHash", () => {
		const spec = baseSpec({
			id: "redaction-adv",
			description: "See C:\\Users\\John Doe\\My Research\\study.tsv and $HOME/private/cohort.csv",
			state: { apiKey: "internal-custom-key-999", safeCount: 12 },
			elements: {
				root: { type: "Stack", props: { direction: "column", gap: "md" }, children: ["t1", "kv1", "tbl1"] },
				t1: {
					type: "Text",
					props: {
						content: "Loaded /Users/alice/My Lab/patients.csv and %USERPROFILE%\\Desktop\\runs\\out.tsv",
					},
				},
				kv1: {
					type: "KeyValue",
					props: {
						items: [
							{ key: "OpenAI API Key", value: "custom-unprefixed-secret-888" },
							{ key: "Genome", value: "GRCh38" },
						],
					},
				},
				tbl1: {
					type: "Table",
					props: {
						columns: [
							{ key: "sample", label: "Sample" },
							{ key: "api_token", label: "Token" },
						],
						rows: [{ sample: "S1", api_token: "raw-row-secret-777" }],
					},
				},
			},
		});
		const exported = exportUiViewBundle(spec);
		for (const leak of [
			"John Doe",
			"My Research",
			"My Lab",
			"patients.csv",
			"$HOME/private",
			"%USERPROFILE%",
			"internal-custom-key-999",
			"custom-unprefixed-secret-888",
			"raw-row-secret-777",
		]) {
			expect(exported.json).not.toContain(leak);
		}
		expect(exported.json).toContain("GRCh38");

		const store = createUiViewsStore(makeDir());
		expect(() => store.applyImport("global", exported.json, { expectedHash: "" })).toThrow(/mismatch/i);
		store.save("global", baseSpec({ id: "MyView", title: "V1" }));
		const updated = store.save("global", baseSpec({ id: "myview", title: "V2" }));
		expect(updated.views).toHaveLength(1);
		expect(updated.views[0]?.spec.title).toBe("V2");
		expect(redactUiErrorPaths("Failed reading \\\\nas01\\lab\\views.json and ~/secret/x")).not.toContain(
			"nas01",
		);
	});
});

describe("T1 & approval adversarial: abort, malformed effect, pre-seeded sessionAllowed, child sessions", () => {
	it("fails closed on signal abort, malformed/escalated outcome effect, and subagent/child sessions", async () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-adv-proj-");
		const ac = new AbortController();
		ac.abort();
		const spy = vi.fn<PermissionConfirm>(async () => true);
		const tool = createUiProposeCustomizationTool({ agentDir, cwd: projectDir, confirm: spy });
		const abortedRes = await tool.execute(
			"c-abort",
			{ kind: "l2_view", scope: "global", spec: baseSpec() as never },
			ac.signal,
			undefined,
			{ cwd: projectDir } as never,
		);
		expect(abortedRes.isError).toBe(true);
		expect(spy).not.toHaveBeenCalled();

		for (const badOutcome of [
			{ allowed: true } as unknown,
			{ allowed: true, effect: "allow_project_rule" },
			{ allowed: true, effect: "allow_session_exact" },
			{ allowed: false, effect: "allow_once" },
		]) {
			const badConfirm: PermissionConfirm = async (_t, _m, meta) => {
				meta?.onContextualOutcome?.(badOutcome as never);
				return true;
			};
			const res = await createUiProposeCustomizationTool({
				agentDir,
				cwd: projectDir,
				confirm: badConfirm,
			}).execute(
				"c-bad-effect",
				{ kind: "l2_view", scope: "global", spec: baseSpec({ id: "never-saved" }) as never },
				undefined,
				undefined,
				{ cwd: projectDir } as never,
			);
			expect(res.details).toMatchObject({ applied: false, denied: true });
		}
		expect(createUiViewsStore(agentDir).list().views).toEqual([]);
	});
});

describe("T1 & approval adversarial: child sessions, pre-seeded sessionAllowed, and malformed effects", () => {
	it("blocks ui_propose_customization in subagent/child sessions via direct execute and permission gate", async () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-adv-child-");
		const tool = createUiProposeCustomizationTool({
			agentDir,
			cwd: projectDir,
			confirm: vi.fn<PermissionConfirm>(async () => true),
		});
		const subagentRes = await tool.execute(
			"c-subagent",
			{ kind: "l2_view", scope: "global", spec: baseSpec() as never },
			undefined,
			undefined,
			{
				cwd: projectDir,
				sessionManager: { getSessionFile: () => "/tmp/subagent-sessions/child.jsonl" },
			} as never,
		);
		expect(subagentRes.isError).toBe(true);
		expect(subagentRes.details).toMatchObject({ applied: false, blocked: true });

		const gateBlocked = await evaluatePermissionCall(
			{
				toolCallId: "tc-child",
				toolName: UI_PROPOSE_CUSTOMIZATION_TOOL,
				input: { kind: "l2_view" },
			} as never,
			{ cwd: projectDir, hasUI: true } as unknown as ExtensionContext,
			{
				agentDir,
				projectRoot: () => projectDir,
				loadConfig: () => ({ ...DEFAULT_PERMISSION_CONFIG, enabled: true }),
				loadWorkspaces: () => ({ version: 1, projects: {} }),
				audit: { record: vi.fn() } as never,
				sessionAllowed: new Set<string>(),
				getMode: () => "fullAccess",
				manualProjectEdits: () => false,
				irreversibleMode: () => "fullAccess",
				isChildSession: () => true,
			},
		);
		expect(gateBlocked).toMatchObject({ block: true });
	});
});

describe("Approval clamping adversarial: pre-seeded sessionAllowed & malformed effects", () => {
	it("never silently approves ui_customization from pre-seeded sessionAllowed or corrupted option effects", async () => {
		let preseedPrompts = 0;
		const gate = new PermissionGate((req) => {
			preseedPrompts += 1;
			gate.respond(req.id, "allowSession");
		});
		gate.bindSession("sess-preseed");
		expect(await gate.confirm("ui_customization:l2_view", "seed", { kind: "other" })).toBe(true);
		expect(
			await gate.confirm("ui_customization:l2_view", "must-prompt", {
				kind: "other",
				scenario: "ui_customization",
			}),
		).toBe(true);
		expect(preseedPrompts).toBe(2);

		let prompted = 0;
		const approvals = new ApprovalService();
		const gate2 = approvals.createGate();
		gate2.bindSession("sess-ui-clamp");
		approvals.register("sess-ui-clamp", gate2);
		approvals.onRequest((req) => {
			prompted += 1;
			approvals.respond(req.id, "allowSession");
		});
		expect(
			await gate2.confirm("ui_customization:l2_view", "m1", { kind: "other", scenario: "ui_customization" }),
		).toBe(true);
		expect(
			await gate2.confirm("ui_customization:l2_view", "m2", { kind: "other", scenario: "ui_customization" }),
		).toBe(true);
		expect(prompted).toBe(2);

		const built = buildContextualApproval({
			title: "ui_customization:l2_view",
			message: "Save",
			scenario: "ui_customization",
		});
		const tamperedRecord = {
			...built,
			options: [{ id: "bad", effect: "allow_project_rule" as const, label: "Escalate" }],
		};
		expect(resolveOptionDecision(tamperedRecord, { optionId: "bad" }).ok).toBe(false);
		const missingEffectRecord = {
			...built,
			options: [{ id: "missing", effect: undefined as never, label: "Missing" }],
		};
		expect(resolveOptionDecision(missingEffectRecord, { optionId: "missing" }).ok).toBe(false);
	});
});
