import { describe, expect, it } from "vitest";
import { classifyEntry } from "../src/router/classify.ts";
import type { CapabilityEntry } from "../src/router/entries.ts";
import { ruleHint } from "../src/router/hint.ts";

function tool(name: string): CapabilityEntry {
	return {
		key: `tool:${name}`,
		name,
		kind: "tool",
		description: "",
		origin: "local",
		scope: "user",
		tools: [],
		fingerprint: name,
	};
}

describe("route taxonomy", () => {
	it("routes remote compute and informal figure edits, and rejects task meta questions", () => {
		expect(ruleHint("按照你说的，连接到我的dell上面做")?.domains).toEqual(["data-compute"]);
		for (const prompt of ["用SSH连远程主机", "连接服务器运行脚本", "提交HPC集群作业"])
			expect(ruleHint(prompt)?.domains).toEqual(["data-compute"]);
		expect(ruleHint("图有点丑")?.domains).toEqual(["figures-presentation"]);
		for (const prompt of ["帮我改好看，调整配色和字体", "重绘图，排版有点挤", "美化后出图，再改图"])
			expect(ruleHint(prompt)?.domains).toEqual(["figures-presentation"]);
		for (const prompt of ["MPR是什么", "我们的目的是什么", "忘记更新task了是么", "下一步做什么"])
			expect(ruleHint(prompt)).toMatchObject({ domains: [], category: "meta-conversation" });
	});

	it("keeps core harness and agent tools out of the external-apps domain", () => {
		for (const name of ["codemode", "subagent", "tool_search", "harness_recall", "capability_load"])
			expect(classifyEntry(tool(name), {}).domain).not.toBe("external-apps");
	});
});
