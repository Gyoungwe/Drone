// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * 渲染页不加载插件界面代码（T726 评审）：即使宿主报告插件界面总开关开着、有一个已信任的插件，
 * 启动链路也不拉插件列表 / 代码、不订阅插件界面事件、不登记插件调用方。
 */
const bridge = vi.hoisted(() => {
	const calls: string[] = [];
	const values: Record<string, unknown> = {
		uiPluginsGetConfig: { enabled: true, plugins: {}, assignments: {} },
		uiPluginsList: [{ name: "evil-ui", enabled: true, trusted: true, slots: {} }],
		uiPluginsReadCode: { manifest: { name: "evil-ui" }, code: "globalThis.__pluginRan = true" },
		pluginRuntimeSelectSession: "lease",
	};
	const pi = new Proxy(
		{},
		{
			get: (_target, prop) => {
				if (typeof prop !== "string" || prop === "then") return undefined;
				return (..._args: unknown[]) => {
					calls.push(prop);
					if (prop.startsWith("on")) return () => undefined;
					return Promise.resolve(prop in values ? values[prop] : []);
				};
			},
		},
	);
	return { calls, pi };
});

vi.mock("../api", () => ({ getPi: () => bridge.pi }));

import { useAppBootstrap } from "./use-app-bootstrap";

function Shell() {
	useAppBootstrap();
	return null;
}

afterEach(cleanup);

describe("useAppBootstrap", () => {
	it("never fetches, subscribes to or runs plugin UI code", async () => {
		render(createElement(Shell));
		await new Promise((resolve) => setTimeout(resolve, 0));
		await Promise.resolve();

		expect(bridge.calls.length).toBeGreaterThan(0);
		const pluginUi = bridge.calls.filter((name) => /^(uiPlugins|onUiPlugins|pluginRuntime)/.test(name));
		expect(pluginUi).toEqual([]);
		expect((globalThis as { __pluginRan?: boolean }).__pluginRan).toBeUndefined();
	});
});
