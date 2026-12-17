import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { replyLanguagePrompt } from "../reply-language";
import type { ProjectTrustStore } from "../session-engine/sdk";
import { ProjectResourceLoader } from "./trust-loader";

const dirs: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "drone-append-"));
	dirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "repo", "pkg");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	return { root, agentDir, cwd };
}

/** Minimal trust store: one fixed decision for every path. */
function trustStore(decision: boolean): ProjectTrustStore {
	const store: Pick<ProjectTrustStore, "get"> = { get: () => decision };
	return Object.assign(Object.create(null), store);
}

function loader(trusted: boolean) {
	return new ProjectResourceLoader({
		trustStore: trustStore(trusted),
		ask: async () => undefined,
		canAsk: () => false,
		buildExtensions: () => [],
		desktopIntegration: { appendSystemPrompt: ["desktop note"], additionalSkillPaths: [] },
	});
}

describe("ProjectResourceLoader APPEND_SYSTEM.md (C2)", () => {
	it("keeps Pi's global APPEND_SYSTEM.md before Drone's desktop and reply-language sections", async () => {
		const { agentDir, cwd } = fixture();
		writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), "GLOBAL APPEND");
		const { resourceLoader } = await loader(false).load(cwd, {
			askTrust: false,
			appendSystemPrompt: ["role"],
		});
		expect(resourceLoader.getAppendSystemPrompt()).toEqual([
			"GLOBAL APPEND",
			"desktop note",
			...replyLanguagePrompt(),
			"role",
		]);
	});

	it("uses the trusted project's .pi/APPEND_SYSTEM.md", async () => {
		const { agentDir, cwd } = fixture();
		writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), "GLOBAL APPEND");
		writeFileSync(join(cwd, ".pi", "APPEND_SYSTEM.md"), "PROJECT APPEND");
		const { resourceLoader } = await loader(true).load(cwd, { askTrust: false });
		expect(resourceLoader.getAppendSystemPrompt()[0]).toBe("PROJECT APPEND");
		expect(resourceLoader.getAppendSystemPrompt()).toContain("desktop note");
	});

	it("never reads an untrusted project's .pi/APPEND_SYSTEM.md", async () => {
		const { cwd } = fixture();
		writeFileSync(join(cwd, ".pi", "APPEND_SYSTEM.md"), "PROJECT APPEND");
		const { resourceLoader } = await loader(false).load(cwd, { askTrust: false });
		expect(resourceLoader.getAppendSystemPrompt()).not.toContain("PROJECT APPEND");
		expect(resourceLoader.getAppendSystemPrompt()[0]).toBe("desktop note");
	});
});

describe("ProjectResourceLoader ancestor context files (C1)", () => {
	it("loads monorepo-root AGENTS.md for a trusted project and drops it when untrusted", async () => {
		const { root, agentDir, cwd } = fixture();
		writeFileSync(join(root, "repo", "AGENTS.md"), "# monorepo");
		writeFileSync(join(cwd, "AGENTS.md"), "# package");
		writeFileSync(join(agentDir, "AGENTS.md"), "# user");
		const trusted = await loader(true).load(cwd, { askTrust: false });
		expect(trusted.resourceLoader.getAgentsFiles().agentsFiles.map((f) => f.content)).toEqual([
			"# user",
			"# monorepo",
			"# package",
		]);
		const untrusted = await loader(false).load(cwd, { askTrust: false });
		expect(untrusted.resourceLoader.getAgentsFiles().agentsFiles.map((f) => f.content)).toEqual(["# user"]);
	});
});
