import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { classifyEntry } from "./classify.ts";
import { ruleHint } from "./hint.ts";
import { mcpConfigEntries } from "./mcp-config-entries.ts";
import { mcpHintLine } from "./render.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

it("routes Computer Use prompts to external-apps and surfaces agent-desktop on demand with zero noise for ordinary local queries", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "drone-agent-desktop-route-"));
	tempDirs.push(agentDir);
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				"agent-desktop": { command: "npx", args: ["-y", "agent-desktop", "mcp"], exposure: "deferred" },
			},
		}),
	);

	const indexed = mcpConfigEntries(agentDir).map((e) => classifyEntry(e, {}));
	expect(indexed[0]?.domain).toBe("external-apps");
	expect(indexed[0]?.description).toContain("computer use");

	for (const positivePrompt of [
		"用 computer use 帮我操作桌面应用",
		"用桌面控制帮我点一下按钮",
		"调用 agent-desktop 截屏并查看窗口",
	]) {
		const route = ruleHint(positivePrompt);
		expect(route?.domains).toContain("external-apps");
		const hint = mcpHintLine(indexed, route?.domains ?? []);
		expect(hint).toContain("agent-desktop");
	}

	for (const negativePrompt of [
		"帮我写一个单细胞差异表达分析脚本",
		"run vitest on packages/harness and fix failing tests",
		"解释一下这篇论文里的统计检验方法",
		"Does this supercomputer use SLURM for job scheduling?",
		"Write a summary for computer users about RNA-seq normalization",
	]) {
		const route = ruleHint(negativePrompt);
		expect(route?.domains ?? []).not.toContain("external-apps");
		expect(mcpHintLine(indexed, route?.domains ?? [])).toBeUndefined();
	}
});
