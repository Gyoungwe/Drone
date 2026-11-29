import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { activeExampleTaskMilestones, composeExampleTaskPrompt, exampleTask } from "@drone/shared";
import { fauxToolCall as call, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { afterEach, expect, it, vi } from "vitest";

const environment = vi.hoisted(() => ({ userData: "" }));
vi.mock("electron", () => ({ app: { isPackaged: false, getPath: () => environment.userData } }));

import {
	builtinCoreAvailable,
	researchPluginAvailable,
	researchPluginDir,
	startBuiltinCore,
} from "./fixtures/builtin-core.mjs";
import { taskSdkExtensionPath } from "./fixtures/extension-paths.mjs";

/** The running scenario's built-in pi-core host. */
const live = {};
afterEach(async () => {
	await live.host?.close();
	delete live.host;
});

/**
 * 六方向示例任务 · 一次授权闭环（真实 SDK 端到端模拟）。
 *
 * 模拟用户：从示例卡发起任务，只在任务授权卡上点一次「同意本次请求」。此后出现的任何弹窗、
 * 权限确认、任务面板操作或再补一句「继续」，都记为一次中断。
 * 模拟模型：像真实模型那样分多个回合工作——先只读准备，再 task_plan；每返回一个副作用
 * （写文件 / 命令 / Zotero 写入 / task_wait）就以一句状态话结束本回合。这是最容易产生
 * 断点的节奏：每一次回合结束都必须由宿主自动接续，而不是等用户。
 */

const PAPERS = [
	{
		doi: "10.1000/gut-pd.2021.001",
		title: "Gut microbiome signatures in prodromal Parkinson's disease",
		creators: [{ last_name: "Doe", first_name: "Jane" }],
		date: "2021",
		publication: "Journal of Examples",
	},
	{
		doi: "10.1000/gut-pd.2023.002",
		title: "Short-chain fatty acids and early Parkinson's diagnosis",
		creators: [{ last_name: "Roe", first_name: "Richard" }],
		date: "2023",
		publication: "Journal of Examples",
	},
];
// Concurrent saves for DOI-less milestones must use distinct allowances from the single task grant.
const SCENARIOS = [
	{
		id: "planning-hypotheses",
		values: { question: "睡眠剥夺是否通过炎症通路影响工作记忆？", background: "" },
	},
	{
		id: "evidence-literature",
		label: "evidence-literature (zotero=no)",
		values: { topic: "肠道菌群与帕金森病早期诊断", years: "2019–2025", zotero: "no" },
	},
	{
		id: "evidence-literature",
		label: "evidence-literature (zotero=yes)",
		values: { topic: "肠道菌群与帕金森病早期诊断", years: "2019–2025", zotero: "yes" },
	},
	{
		id: "analysis-explore",
		values: { data: "data.csv", question: "treatment 组与 control 组的 score 是否有差异" },
		fixtures: { "data.csv": "group,score\ntreatment,1.2\ncontrol,0.8\n" },
		shell: "echo quality-check-ok",
	},
	{
		id: "writing-section",
		values: { section: "Introduction", material: "", venue: "" },
	},
	{
		id: "presentation-figures",
		values: { results: "results.csv", format: "pptx" },
		fixtures: { "results.csv": "condition,mean,sd\nA,1.0,0.1\nB,1.4,0.2\n" },
		shell: "echo figures-rendered",
	},
	{
		id: "engineering-handoff",
		values: { project: ".", recipient: "" },
		shell: "echo inventory-only",
	},
];
const EFFECT_TOOLS = new Set(["write", "bash", "research_zotero_save", "task_wait"]);

/** Only the connector upstream is simulated; the host still authorizes every write and reads it back. */
function zoteroConnector() {
	const items = [],
		writes = [];
	const json = (value, status = 200, total = 0) =>
		new Response(JSON.stringify(value), {
			status,
			headers: { "content-type": "application/json", "total-results": String(total) },
		});
	const fetchImpl = async (url, init) => {
		const { host, pathname, searchParams } = new URL(url);
		if (host !== "127.0.0.1:23119") throw new Error(`Unexpected upstream ${host}`);
		if (init.method === "POST" && pathname === "/connector/ping") return json({});
		if (init.method === "POST" && pathname === "/connector/getSelectedCollection")
			return json({ libraryID: 1, libraryName: "Test Library", libraryEditable: true });
		if (init.method === "POST" && pathname === "/connector/saveItems") {
			const saved = JSON.parse(init.body.toString()).items;
			writes.push(saved);
			for (const item of saved) {
				const key = `SAVE${String(items.length + 1).padStart(4, "0")}`;
				items.push({ key, data: { ...item, key, collections: [] } });
			}
			return json({}, 201);
		}
		if (init.method === "GET" && pathname === "/api/users/0/items") {
			const matches = items.filter((item) => item.data.DOI === searchParams.get("q"));
			return json(matches, 200, matches.length);
		}
		if (init.method === "GET" && /^\/api\/users\/0\/items\/[A-Z0-9]{8}\/children$/.test(pathname))
			return json([]);
		throw new Error(`Unexpected Zotero request ${init.method} ${pathname}`);
	};
	return { items, writes, fetchImpl };
}

async function installResearch(host) {
	await cp(researchPluginDir, join(host.builtinRoot, "@gyoungwe/pi-research"), { recursive: true });
	await host.manager.scanAll();
	// The user approves the package's policy at install, so the host's Zotero key may stand in.
	for (const source of host.manager.pendingPolicyApprovals())
		await host.manager.recordPolicyDecision(source, true);
}

function assertZoteroSaves(messages, zotero, allowances) {
	const saves = messages.filter((m) => m.role === "toolResult" && m.toolName === "research_zotero_save");
	expect(saves).toHaveLength(PAPERS.length);
	expect(zotero.writes).toHaveLength(PAPERS.length);
	for (const paper of PAPERS) {
		expect(zotero.writes.filter((items) => items.length === 1 && items[0].DOI === paper.doi)).toHaveLength(1);
		expect(saves.find((m) => m.details.doi === paper.doi)?.details).toMatchObject({
			status: "saved",
			zoteroKey: zotero.items.find((item) => item.data.DOI === paper.doi).key,
			consent: { via: "task-grant", milestoneId: expect.any(String) },
		});
	}
	const allowanceIds = allowances.mock.calls.map(([, , id]) => id);
	expect(allowanceIds).toHaveLength(PAPERS.length);
	expect(new Set(allowanceIds).size).toBe(PAPERS.length);
	expect(allowances.mock.results.map(({ value }) => value)).toEqual(PAPERS.map(() => true));
	expect(saves.map((m) => m.details.consent.milestoneId).sort()).toEqual(allowanceIds.sort());
}

/** 示例里程碑 → task_plan 契约：file 用建议文件名；zotero_item 每篇一条、DOI 留空；human_review 原样。 */
function contractFor(task, values) {
	const milestones = [];
	for (const m of activeExampleTaskMilestones(task, values)) {
		if (m.acceptance.kind === "zotero_item") {
			for (const [i, paper] of PAPERS.entries())
				milestones.push({
					id: `m${milestones.length + 1}`,
					title: `${m.title.zh} · 第 ${i + 1} 篇`,
					acceptance: { kind: "zotero_item" },
					paper,
				});
			continue;
		}
		const hint = m.acceptance.hint || `deliverable-${milestones.length + 1}.md`;
		const path = hint.endsWith("/") ? `${hint}figure-1.svg` : hint;
		milestones.push({
			id: `m${milestones.length + 1}`,
			title: m.title.zh,
			acceptance: m.acceptance.kind === "file" ? { kind: "file", path } : { kind: m.acceptance.kind },
			path: m.acceptance.kind === "file" ? path : null,
		});
	}
	return milestones;
}
function contentFor(path, title) {
	if (path.endsWith(".svg"))
		return `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><title>${title}</title></svg>\n`;
	return `# ${title}\n\n模拟模型在授权范围内生成的交付内容。\n`;
}
const textOf = (message) =>
	(message?.content || [])
		.filter((b) => b.type === "text")
		.map((b) => b.text)
		.join(" ");

/** 脚本化模型：按上下文推断下一步；每个副作用返回后先结束回合（真实模型的常见节奏）。 */
function scriptedModel(task, scenario, contract) {
	const plan = {
		goal: task.goal.zh,
		summary: `${task.title.zh}：${task.goal.zh}`,
		writeDirectories: ["."],
		milestones: contract.map(({ id, title, acceptance }) => ({ id, title, acceptance })),
	};
	const steps = [];
	if (scenario.shell)
		steps.push({
			label: "bash",
			matches: (tc) => tc.name === "bash",
			calls: () => [call("bash", { command: scenario.shell })],
		});
	for (const m of contract.filter((m) => m.path))
		steps.push({
			label: `write ${m.path}`,
			matches: (tc) => tc.name === "write" && tc.arguments?.path === m.path,
			calls: () => [call("write", { path: m.path, content: contentFor(m.path, m.title) })],
		});
	const zotero = contract.filter((m) => m.paper);
	if (zotero.length)
		steps.push({
			label: "zotero batch",
			matches: (tc) => tc.name === "research_zotero_save",
			// 一次并行批量写入（真实模型常这么做）：每篇一条，DOI 到此时才知道
			calls: () => zotero.map((m) => call("research_zotero_save", { ...m.paper })),
			done: (calls, ok) =>
				zotero.every((m) =>
					calls.some(
						(tc) => tc.name === "research_zotero_save" && tc.arguments?.doi === m.paper.doi && ok(tc),
					),
				),
		});
	for (const m of contract.filter((m) => m.acceptance.kind === "human_review"))
		steps.push({
			label: `review ${m.id}`,
			matches: (tc) => tc.name === "task_wait" && tc.arguments?.milestoneId === m.id,
			calls: () => [
				call("task_wait", {
					kind: "review",
					title: `请过目：${m.title}`,
					reason: "这一项约定由你亲自看过才算完成",
					milestoneId: m.id,
				}),
			],
		});
	const decide = (context) => {
		const messages = context.messages;
		const calls = [];
		for (const m of messages)
			if (m.role === "assistant") for (const b of m.content) if (b.type === "toolCall") calls.push(b);
		const results = new Map();
		for (const m of messages) if (m.role === "toolResult") results.set(m.toolCallId, m);
		const ok = (tc) => {
			const r = results.get(tc.id);
			return !!r && !r.isError;
		};
		const last = messages[messages.length - 1];
		// 真实模型看到工具不在当前可见集合里时，会先 capability_load（宿主按需暴露工具，不算中断）
		// pi-ai 1.0 passes a TranscriptContext to providers. Tool declarations live
		// on its system messages rather than on the legacy `context.tools` field.
		const visible = new Set(getCurrentTools(context.messages || []).map((t) => t.name));
		const needed = ["write", ...(scenario.shell ? ["bash"] : [])];
		if (needed.some((name) => !visible.has(name)))
			return reply([call("capability_load", { capabilities: ["coding", "files"], task: task.title.zh })], {
				stopReason: "toolUse",
			});
		const planCall = calls.find((tc) => tc.name === "task_plan");
		if (!planCall) return reply([call("task_plan", plan)], { stopReason: "toolUse" });
		if (!/"authorized":true/.test(textOf(results.get(planCall.id))))
			return reply("没有获得授权，任务停在原地，不改动任何文件。");
		if (last?.role === "toolResult" && EFFECT_TOOLS.has(last.toolName))
			return reply(`这一步（${last.toolName}）已经返回；剩余交付接着做。`);
		for (const step of steps) {
			const attempts = calls.filter(step.matches);
			const finished = step.done ? step.done(calls, ok) : attempts.some(ok);
			if (finished) continue;
			if (attempts.length >= 2) return reply(`${step.label} 连续失败两次，停止重试，等待说明。`);
			return reply(step.calls(), { stopReason: "toolUse" });
		}
		const lastEffect = Math.max(-1, ...calls.map((tc, i) => (EFFECT_TOOLS.has(tc.name) ? i : -1)));
		if (!calls.some((tc, i) => tc.name === "task_status" && i > lastEffect && ok(tc)))
			return reply([call("task_status", {})], { stopReason: "toolUse" });
		return reply("约定的交付都已完成，文件都在项目目录里。");
	};
	return (context) => {
		const response = decide(context);
		if (process.env.ONE_AUTH_DEBUG) {
			const trail = context.messages
				.map((m) =>
					m.role === "toolResult"
						? `R:${m.toolName}${m.isError ? "!" : ""}`
						: m.role === "assistant"
							? `A:${m.content.map((b) => (b.type === "toolCall" ? b.name : "text")).join("+")}`
							: `${m.role}:${m.customType || ""}`,
				)
				.join(" ");
			const chosen = response.content
				.map((b) => (b.type === "toolCall" ? b.name : `text(${b.text.slice(0, 30)})`))
				.join("+");
			const errors = context.messages
				.filter((m) => m.role === "toolResult" && m.isError)
				.map((m) => `${m.toolName}: ${textOf(m).slice(0, 300)}`);
			console.log(
				`DECIDE [${trail}] -> ${chosen}${errors.length ? `\n  ERRORS: ${errors.join(" | ")}` : ""}`,
			);
		}
		return response;
	};
}

/** The task's current state, from the built-in's own status operation. */
async function latestTask(s) {
	return (await s.status()).snapshot;
}

it
	.skipIf(!builtinCoreAvailable || !researchPluginAvailable)
	.each(SCENARIOS.map((s) => ({ ...s, label: s.label || s.id })))(
	"$label: one authorization, then the task completes without further interruptions",
	async (scenario) => {
		const task = exampleTask(scenario.id);
		const metrics = { asks: [], nudges: 0 };
		const contract = contractFor(task, scenario.values);
		const zotero = zoteroConnector();
		const network = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
			throw new Error("Network forbidden in fixture");
		});
		if (scenario.values.zotero === "yes") network.mockImplementation(zotero.fetchImpl);
		live.host = await startBuiltinCore({
			root: await realpath(await mkdtemp(join(tmpdir(), "drone-one-auth-"))),
			setUserData: (path) => {
				environment.userData = path;
			},
			respond: scriptedModel(task, scenario, contract),
			// Every host permission dialog is an interruption; allow it so the run can still finish.
			permission: "allow",
			// 模拟用户：插件提出的每个问题都是一次中断，选最能推进的选项让流程走完。
			answer: (question) => {
				const options = (question.options || []).map((o) => o.value);
				metrics.asks.push(question.title || question.question);
				return (
					["接着做完剩下的", "我已亲自看过这些内容", "提交所需文件"].find((o) => options.includes(o)) ||
					options.at(-1)
				);
			},
			backend: {
				projectTrust: true,
				webFetch: false,
				subagentPreferBuiltin: false,
				desktopIntegration: { additionalExtensionPaths: [taskSdkExtensionPath("obsidian-workbench.mjs")] },
			},
		});
		if (scenario.values.zotero === "yes") await installResearch(live.host);
		const allowances = vi.spyOn(live.host.service.getTaskGrants(), "consumeAllowance");
		const s = await live.host.open("project");
		for (const [name, content] of Object.entries(scenario.fixtures || {})) {
			await mkdir(dirname(join(s.cwd, name)), { recursive: true });
			await writeFile(join(s.cwd, name), content);
		}
		// 示例卡发出的那条首条消息（去掉 /skill 前缀：技能展开与授权链路无关）
		await s.prompt(composeExampleTaskPrompt(task, scenario.values, "zh").replace(/^\/\S+\s*/, ""));
		let current = await latestTask(s);
		for (let round = 0; round < 8 && current?.state !== "completed"; round++) {
			// 没有弹窗、没有待办，任务却停了：用户只能再说一句「继续」
			metrics.nudges++;
			await s.prompt("继续");
			current = await latestTask(s);
		}
		console.log(
			`ONE-AUTH ${JSON.stringify({
				scenario: scenario.label,
				dialogs: live.host.dialogs,
				permissions: live.host.permissions,
				asks: metrics.asks,
				nudges: metrics.nudges,
				state: current?.state,
				milestones: current?.milestones.map((m) => `${m.id}:${m.state}`),
			})}`,
		);
		if (scenario.values.zotero !== "yes") expect(network).not.toHaveBeenCalled();
		for (const m of contract.filter((m) => m.path))
			expect(await readFile(join(s.cwd, m.path), "utf8")).toContain(m.title);
		// 一次授权：唯一的弹窗是宿主的任务授权；没有权限确认、没有插件提问、不用再说「继续」。
		expect(live.host.dialogs).toEqual(["capability:task.grant.request"]);
		expect(live.host.permissions).toEqual([]);
		expect(metrics.asks).toEqual([]);
		expect(metrics.nudges).toBe(0);
		expect(current?.state).toBe("completed");
		expect(current.milestones.every((m) => m.state === "completed")).toBe(true);
		expect(s.errors).toEqual([]);
		const failed = s.session.messages.filter((m) => m.role === "toolResult" && m.isError);
		expect(failed.map((m) => m.toolName)).toEqual([]);
		if (scenario.values.zotero === "yes") assertZoteroSaves(s.session.messages, zotero, allowances);
	},
	120000,
);
