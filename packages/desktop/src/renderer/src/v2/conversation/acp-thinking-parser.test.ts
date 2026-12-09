// @vitest-environment jsdom
import type { ChatRow, ProcessSegment, UIToolCall } from "@drone/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useI18nStore } from "../../i18n";
import { parseAcpThinking, stripOuterThoughtFence, summarizeThought } from "./acp-thinking-parser";
import { ProcessBlock } from "./ProcessBlock";
import { deriveRun, stepsFromRows } from "./process-model";

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
});

afterEach(() => {
	cleanup();
});

const makeTool = (name: string, args: string, state: UIToolCall["state"], output = ""): UIToolCall => ({
	key: `${name}-${args}`,
	id: name,
	name,
	args,
	output,
	state,
});

describe("parseAcpThinking", () => {
	it("splits mixed thought, ACP tool, and ACP plan segments in order without exposing protocol tags", () => {
		const raw = [
			"先排查配置文件路径",
			"[Antigravity tool: grep_search src/app.ts — pending]",
			"[Antigravity tool update: grep_search src/app.ts — completed]",
			"[Antigravity plan]",
			"- [completed] 检查配置文件",
			"- [in_progress] 修复路径解析",
			"- [pending] 补充回归单测",
			"接下来准备修改代码。",
		].join("\n");

		const segments = parseAcpThinking(raw);
		expect(segments).toEqual([
			{ kind: "thought", text: "先排查配置文件路径", summary: "先排查配置文件路径" },
			{ kind: "acpTool", name: "grep_search", title: "grep_search src/app.ts", status: "done", detail: "" },
			{
				kind: "acpPlan",
				entries: [
					{ status: "completed", content: "检查配置文件" },
					{ status: "in_progress", content: "修复路径解析" },
					{ status: "pending", content: "补充回归单测" },
				],
				summary: "修复路径解析",
			},
			{ kind: "thought", text: "接下来准备修改代码。", summary: "接下来准备修改代码。" },
		]);
		expect(summarizeThought("[Antigravity tool: foo — pending]\n真正的思考首行")).toBe("真正的思考首行");
	});

	it("deduplicates MCP bridge tools when matching Pi tools already exist in item.tools", () => {
		const raw = [
			"读取配置文件",
			"[Antigravity tool: pi_read package.json — completed]",
			"[Antigravity tool: pi_bash ls -la — completed]",
			"[Antigravity tool: grep_search token — completed]",
		].join("\n");

		const segments = parseAcpThinking(raw, ["read", "bash"]);
		expect(segments).toHaveLength(2);
		expect(segments[0]).toMatchObject({ kind: "thought", text: "读取配置文件" });
		expect(segments[1]).toMatchObject({ kind: "acpTool", name: "grep_search", status: "done" });
	});

	it("strips redundant outer python/text code fences on natural-language thoughts while keeping genuine code", () => {
		const wrappedProse = "```python\n先分析用户需求，再决定下一步如何修改配置。\n```";
		expect(stripOuterThoughtFence(wrappedProse)).toBe("先分析用户需求，再决定下一步如何修改配置。");

		const embeddedCode = "先看看这段脚本：\n\n```python\nimport os\ndef run():\n    return os.getcwd()\n```";
		expect(stripOuterThoughtFence(embeddedCode)).toBe(embeddedCode);

		const pureCode = "```python\nimport os\ndef run():\n    return os.getcwd()\n```";
		expect(stripOuterThoughtFence(pureCode)).toBe(pureCode);

		const multiLinePython = '```python\ndata = {\n    "a": 1,\n    "b": 2,\n    "c": 3,\n}\n```';
		expect(stripOuterThoughtFence(multiLinePython)).toBe(multiLinePython);

		const jsonCode = '```json\n{\n  "name": "drone",\n  "version": "1.0.0"\n}\n```';
		expect(stripOuterThoughtFence(jsonCode)).toBe(jsonCode);

		const tsCode = "```ts\nexport interface Foo {\n  bar: string;\n}\n```";
		expect(stripOuterThoughtFence(tsCode)).toBe(tsCode);
	});

	it("updates the exact matching ACP tool entry when multiple tools share the same name", () => {
		const raw = [
			"[Antigravity tool: grep_search src/a.ts — running]",
			"[Antigravity tool: grep_search src/b.ts — running]",
			"[Antigravity tool update: grep_search src/a.ts — completed]",
		].join("\n");
		const segments = parseAcpThinking(raw);
		expect(segments).toEqual([
			{ kind: "acpTool", name: "grep_search", title: "grep_search src/a.ts", status: "done", detail: "" },
			{ kind: "acpTool", name: "grep_search", title: "grep_search src/b.ts", status: "active", detail: "" },
		]);
	});
});

describe("process-model ACP permission detail", () => {
	it("hides raw UUID requestId JSON for antigravity_acp_permission while keeping human-readable output", () => {
		const row: Extract<ChatRow, { kind: "metaGroup" }> = {
			kind: "metaGroup",
			key: "g-perm",
			working: false,
			endImmediately: false,
			subagentCount: 0,
			items: [
				{
					thinking: "",
					tools: [
						makeTool(
							"antigravity_acp_permission",
							'{"requestId":"550e8400-e29b-41d4-a716-446655440000"}',
							"done",
							"Recorded: 1. Allow once [allow once]",
						),
					],
				},
			],
		};
		const steps = stepsFromRows([row]);
		expect(steps).toHaveLength(1);
		expect(steps[0]?.detail).toBe("");
		expect(steps[0]?.output).toBe("Recorded: 1. Allow once [allow once]");
	});
});

describe("ProcessBlock ACP prose & plan rendering", () => {
	it("renders thinking detail with .v2-step-prose and plan entries as list instead of .v2-code-block", () => {
		const row: Extract<ChatRow, { kind: "metaGroup" }> = {
			kind: "metaGroup",
			key: "g-acp",
			working: true,
			endImmediately: false,
			subagentCount: 0,
			items: [
				{
					thinking: [
						"```python",
						"先核对配置项，再执行检查。",
						"```",
						"[Antigravity plan]",
						"- [completed] 读取设置",
						"- [in_progress] 校验账号",
					].join("\n"),
					tools: [makeTool("read", '{"path":"package.json"}', "done", '{"name":"drone"}')],
				},
			],
		};
		const seg: ProcessSegment = {
			kind: "process",
			key: "seg-acp",
			rows: [row],
			working: true,
			stages: 0,
			tools: 1,
			subagents: 0,
			categories: [],
		};
		const run = deriveRun(seg);
		render(createElement(ProcessBlock, { run }));

		const steps = screen.getAllByTestId("v2-process-step");
		expect(steps).toHaveLength(3);

		// Expand thinking prose step
		fireEvent.click(steps[0]?.querySelector("button.v2-step-head") as HTMLElement);
		const prose = screen.getByTestId("v2-step-prose");
		expect(prose.className).toContain("v2-step-prose");
		expect(prose.textContent).toBe("先核对配置项，再执行检查。");
		expect(steps[0]?.querySelector("pre.v2-code-block")).toBeNull();

		// Expand plan step
		fireEvent.click(steps[1]?.querySelector("button.v2-step-head") as HTMLElement);
		const plan = screen.getByTestId("v2-step-plan");
		expect(plan.textContent).toContain("读取设置");
		expect(plan.textContent).toContain("校验账号");

		// Expand real tool step: still uses .v2-code-block
		fireEvent.click(steps[2]?.querySelector("button.v2-step-head") as HTMLElement);
		expect(steps[2]?.querySelector("pre.v2-code-block")).not.toBeNull();
	});
});
