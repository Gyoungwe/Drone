import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerCustomOverride, registerPromptExtension } from "@gyoungwe/drone-harness";
import { afterEach, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "../session-engine/sdk";
import { ProjectTrustStore } from "../session-engine/sdk";
import { createUiOverridesStore } from "./ui-overrides-store";

const tempDirs: string[] = [];

function makeDir(prefix = "drone-ui-prefix-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

async function renderSystemPrefix(agentDir: string, projectDir: string) {
	const handlers = new Map<string, Array<(ev: unknown, ctx: ExtensionContext) => unknown>>();
	const registeredTools: string[] = [];
	const pi = {
		on: (ev: string, fn: (ev: unknown, ctx: ExtensionContext) => unknown) => {
			handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
		},
		registerTool: (tool: { name: string }) => registeredTools.push(tool.name),
		registerCommand: vi.fn(),
		appendEntry: vi.fn(),
		getAllTools: () => registeredTools.map((name) => ({ name, description: name })),
		getActiveTools: () => ["read", "bash"],
		getCommands: () => [],
	} as unknown as ExtensionAPI;

	registerCustomOverride(pi, { agentDir });
	registerPromptExtension(pi, { getSkills: () => ["bio-qc"] });

	const ctx = {
		cwd: projectDir,
		model: { provider: "google-ai-ultra", id: "gemini-4-neon" },
		sessionManager: {
			getSessionId: () => "sess-ui-prefix-zero-drift",
			getBranch: () => [],
		},
	} as unknown as ExtensionContext;

	const sections: Record<string, string> = {};
	for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);
	for (const fn of handlers.get("before_agent_start") ?? []) {
		await fn(
			{
				messageType: "user",
				prompt: "Analyze RNA-seq counts",
				systemPrompt: "BASE_SYSTEM_PROMPT",
				systemPromptOptions: { sections },
			},
			ctx,
		);
	}
	const combined = JSON.stringify({
		sections,
		activeTools: pi.getActiveTools(),
	});
	return { digest: sha256(combined), combined };
}

it("keeps System Prefix SHA-256 100% byte-identical across L1 UI override save, project save, reset, and rollback", async () => {
	const agentDir = makeDir();
	const projectDir = makeDir("drone-ui-prefix-proj-");
	new ProjectTrustStore(agentDir).set(projectDir, true);

	const before = await renderSystemPrefix(agentDir, projectDir);

	const store = createUiOverridesStore(agentDir, { cwd: projectDir });
	const savedGlobal = store.save("global", {
		schemaVersion: 1,
		themePreset: "light-glass",
		accentPalette: "terracotta",
		fontSize: 16,
		readingLineHeight: "relaxed",
		tableDensity: "compact",
		sidebar: { hiddenRoutes: ["slides", "squadron"] },
		inspector: { hiddenTabs: ["ledger"], defaultCollapsedSections: ["memory"] },
		dock: { activePreset: "paper-reading" },
		homeCards: [
			{
				id: "qc-shortcut",
				title: "RNA-seq QC",
				action: { kind: "prefill_prompt", prompt: "Run FastQC on all FASTQ files." },
			},
		],
	});
	const afterGlobalSave = await renderSystemPrefix(agentDir, projectDir);
	expect(afterGlobalSave.digest).toBe(before.digest);
	expect(afterGlobalSave.combined).toBe(before.combined);

	store.save("project", {
		schemaVersion: 1,
		dock: {
			activePreset: "lab-desk",
			customPresets: [{ id: "lab-desk", name: "Lab Desk", panels: ["chat", "inspector"] }],
		},
	});
	const afterProjectSave = await renderSystemPrefix(agentDir, projectDir);
	expect(afterProjectSave.digest).toBe(before.digest);

	store.reset("global");
	const afterReset = await renderSystemPrefix(agentDir, projectDir);
	expect(afterReset.digest).toBe(before.digest);

	const snapId = savedGlobal.history[0]?.id;
	if (!snapId) throw new Error("Expected snapshot id");
	store.rollback("global", snapId);
	const afterRollback = await renderSystemPrefix(agentDir, projectDir);
	expect(afterRollback.digest).toBe(before.digest);
});
