import { expect, it } from "vitest";
import { carryDomains, prepareRoutePrompt, stripCapabilityInstructions } from "../src/router/route-carry.ts";

const user = (text: string) => ({ type: "message", message: { role: "user", content: text } });
const hint = (domains: string[], source = "rule") => ({
	type: "custom_message",
	customType: "drone-route-hint",
	details: { v: 1, domains, source },
});
const expanded = (domains: string[], action = "load") => ({
	type: "custom",
	customType: "drone-capability-expanded",
	data: { v: 1, domains, action },
});

it("recognizes pure continuation phrases and inherits recent route and expanded entries", () => {
	const branch = [
		user("先做数据清洗"),
		hint(["data-compute"]),
		user("继续"),
		expanded(["figures-presentation"]),
	];
	const prepared = prepareRoutePrompt("你来继续吧", branch);
	expect(prepared).toMatchObject({
		text: "你来继续吧",
		explicitCapabilityRequest: false,
		continuation: true,
		domains: ["figures-presentation", "data-compute"],
	});
	expect(prepareRoutePrompt("都补上", []).domains).toEqual([]);
	expect(prepareRoutePrompt("按这个做", []).continuation).toBe(true);
	expect(prepareRoutePrompt("好", branch).continuation).toBe(true);
});

it("removes capability meta instructions before routing and keeps the structured signal", () => {
	expect(stripCapabilityInstructions("按照你说的，连接到我的dell上面做，加载相关能力")).toEqual({
		text: "按照你说的，连接到我的dell上面做",
		explicitCapabilityRequest: true,
	});
	expect(prepareRoutePrompt("记得加载能力，继续", [hint(["figures-presentation"])])).toMatchObject({
		explicitCapabilityRequest: true,
		continuation: true,
		domains: ["figures-presentation"],
	});
	expect(prepareRoutePrompt("加载一下相关能力", [])).toMatchObject({
		text: "",
		explicitCapabilityRequest: true,
		continuation: true,
		domains: [],
	});
});

it("clears older route carry when a new topic receives an independent route", () => {
	const branch = [
		user("旧的文献检索"),
		hint(["literature-web"]),
		user("最近的数据清洗"),
		hint(["data-compute"]),
		user("图表排版"),
		hint(["figures-presentation"]),
		expanded(["figures-presentation"]),
	];
	expect(carryDomains(branch)).toEqual(["figures-presentation"]);
	expect(
		carryDomains([
			...branch,
			user("新任务一"),
			hint(["writing-review"], "jev"),
			user("新任务二"),
			hint(["stats-ml"], "rule"),
		]),
	).toEqual(["stats-ml"]);
	const expandedOnly = [user("加载计算能力"), expanded(["data-compute"]), user("继续")];
	expect(carryDomains([...expandedOnly, expanded(["data-compute"], "unload")])).toEqual([]);
	expect(carryDomains([...expandedOnly, expanded([], "reset")])).toEqual([]);
});

it("enforces MAX_CARRY_HOPS = 1 and resets carry on meta or no-route turns", () => {
	expect(
		carryDomains([
			user("先做文献检索"),
			hint(["literature-web"]),
			user("继续"),
			hint(["literature-web"], "carry"),
		]),
	).toEqual([]);
	expect(
		carryDomains([user("先做文献检索"), hint(["literature-web"]), user("计划书在哪"), hint([], "meta")]),
	).toEqual([]);
	expect(carryDomains([user("先做文献检索"), hint(["literature-web"]), user("计划书在哪")])).toEqual([]);
});
