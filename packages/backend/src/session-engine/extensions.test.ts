import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MCP_STATUS_EVENT } from "../mcp/native-extension";
import type { MemoryStore } from "../memory/store";
import { createDroneRuntime } from "../runtime";
import { SessionTraces } from "../session/traces";
import {
	buildSessionCustomTools,
	buildSessionExtensionFactories,
	createHostEventBus,
	type SessionExtensionDependencies,
} from "./extensions";
import { DefaultResourceLoader, SettingsManager } from "./sdk";

function dependencies(): SessionExtensionDependencies {
	return {
		runtime: createDroneRuntime(),
		getModelRuntime: async () => {
			throw new Error("not used in this test");
		},
		getSubagentModel: async () => undefined,
		traces: new SessionTraces(),
		onEvent: () => undefined,
		setMcpStatus: () => undefined,
	};
}

const RETIRED_HOST_TOOLS = [
	"ask_user",
	"set_status",
	"todo",
	"webfetch",
	"ssh",
	"ssh_hosts",
	"show_image",
	"compute_route",
	"bio_databases",
	"bio_environment",
	"bio_env_registry",
];

describe("core tool wiring", () => {
	it("registers no retired host tools or memory tools when extensions own them", async () => {
		const deps = dependencies();
		const tools = buildSessionCustomTools(deps).map((tool) => tool.name);
		for (const name of RETIRED_HOST_TOOLS) expect(tools).not.toContain(name);
		// File memory belongs to pi-core only (T756); observation memory has no tools.
		expect(tools.filter((tool) => tool.startsWith("memory_"))).toEqual([]);
		await deps.runtime.dispose();
	});
});

describe("host event bus (T762)", () => {
	it("is the loader's pi.events: extensions reach the host during init without an inline forwarder", async () => {
		const root = mkdtempSync(join(tmpdir(), "drone-host-bus-"));
		const received: Array<{ cwd: string; status: unknown }> = [];
		const deps = {
			...dependencies(),
			setMcpStatus: (cwd: string, status: unknown) => received.push({ cwd, status }),
		};
		const bus = createHostEventBus(deps, root);
		const status = { servers: [] };
		const loader = new DefaultResourceLoader({
			cwd: root,
			agentDir: join(root, "agent"),
			settingsManager: SettingsManager.inMemory({}),
			eventBus: bus,
			noExtensions: true,
			noSkills: true,
			extensionFactories: [
				(pi) => {
					pi.events.emit(MCP_STATUS_EVENT, status);
				},
			],
		});
		await loader.reload();
		expect(received).toEqual([{ cwd: root, status }]);
		await deps.runtime.dispose();
		rmSync(root, { recursive: true, force: true });
	});
});

describe("session summary disables thinking (P0-6)", () => {
	it("passes reasoning: undefined and thinking-off onPayload to completeSimple for session summaries", async () => {
		const strataModel = {
			id: "qwen4-35b-a3b",
			provider: "strata",
			api: "openai-completions",
			baseUrl: "http://10.126.126.5:8080/v1",
			reasoning: true,
		};
		const completeSimple = vi.fn(async (_model, _ctx, options) => {
			const patched = options?.onPayload?.({ model: "qwen4-35b-a3b", messages: [] }, strataModel);
			expect(patched).toEqual({
				model: "qwen4-35b-a3b",
				messages: [],
				enable_thinking: false,
				chat_template_kwargs: { enable_thinking: false },
			});
			return {
				stopReason: "stop",
				content: [{ type: "text", text: "标题：完成分析\n已总结关键结论。" }],
			};
		});
		const upsertSummary = vi.fn();
		const memoryStore = {
			isEnabled: () => true,
			upsertSummary,
		} as unknown as MemoryStore;
		const deps: SessionExtensionDependencies = {
			...dependencies(),
			memory: memoryStore,
			getModelRuntime: async () =>
				({
					completeSimple,
				}) as unknown as Awaited<ReturnType<SessionExtensionDependencies["getModelRuntime"]>>,
		};

		const factories = buildSessionExtensionFactories(deps, "/tmp/project", undefined);
		const memoryExt = factories.find(
			(ext): ext is Extract<typeof ext, { name: string; factory: unknown }> =>
				typeof ext === "object" && ext !== null && "factory" in ext && ext.name === "memory",
		);
		expect(memoryExt).toBeDefined();

		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		if (memoryExt) {
			memoryExt.factory({
				events: {
					on: () => () => undefined,
				},
				on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => {
					handlers.set(event, fn);
				},
			} as unknown as Parameters<typeof memoryExt.factory>[0]);
		}

		const agentEnd = handlers.get("agent_end");
		expect(agentEnd).toBeDefined();
		agentEnd?.(
			{
				messages: [
					{ role: "user", content: "请总结这次实验结果" },
					{ role: "assistant", content: [{ type: "text", text: "实验结果显示差异显著。" }] },
				],
			},
			{
				isProjectTrusted: () => true,
				sessionManager: { getSessionId: () => "sess-1" },
				model: strataModel,
			},
		);

		await vi.waitFor(() => expect(upsertSummary).toHaveBeenCalledTimes(1));
		expect(completeSimple).toHaveBeenCalledTimes(1);
		const callOptions = completeSimple.mock.calls[0]?.[2] as Record<string, unknown>;
		expect(callOptions.maxTokens).toBe(500);
		expect("reasoning" in callOptions).toBe(true);
		expect(callOptions.reasoning).toBeUndefined();
		expect(typeof callOptions.onPayload).toBe("function");
		await deps.runtime.dispose();
	});
});
