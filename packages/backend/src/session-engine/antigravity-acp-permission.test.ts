import type { AskRequest } from "@drone/shared";
import { describe, expect, it, vi } from "vitest";
import type { PermissionGate } from "../permissions/gate";
import { AskGate } from "../session/ask-gate";
import { makeUiContext } from "../session/ui-context";
import {
	ANTIGRAVITY_PERMISSION_TOOL_NAME,
	ensureAntigravityPermissionToolActive,
	formatAntigravityPermissionTitle,
	selectAutoAllowPermissionOption,
	wrapAntigravityPermissionTool,
} from "./antigravity-acp-permission";
import type { ExtensionAPI, ToolDefinition } from "./sdk";

type ToolExecCtx = Parameters<ToolDefinition["execute"]>[4];

const PERMISSION_RESULT_KIND = "pi-antigravity-acp-permission-v1";

function createFakeUpstreamPermissionTool(): ToolDefinition {
	const options = [
		{ id: "opt-allow-once", label: "Allow once", kind: "allow_once" },
		{ id: "opt-reject-once", label: "Reject", kind: "reject_once" },
	];
	const labels = options.map((opt, idx) => `${idx + 1}. ${opt.label} [${opt.kind.replaceAll("_", " ")}]`);
	return {
		name: ANTIGRAVITY_PERMISSION_TOOL_NAME,
		label: "Antigravity ACP Permission",
		description: "Presents an Antigravity ACP permission request to the user.",
		parameters: {} as ToolDefinition["parameters"],
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const requestId = (params as { requestId: string }).requestId;
			const selected = await ctx.ui.select("Run local tool\n\nAllow reading workspace file?", labels);
			const idx = selected === undefined ? -1 : labels.indexOf(selected);
			const optionId = idx < 0 ? undefined : options[idx]?.id;
			return {
				content: [{ type: "text", text: optionId ? `Recorded: ${selected}` : "Permission denied." }],
				details: {
					kind: PERMISSION_RESULT_KIND,
					requestId,
					...(optionId ? { optionId } : {}),
					cancelled: optionId === undefined,
				},
			};
		},
	};
}

describe("antigravity-acp-permission bridge", () => {
	it("waits for user selection via AskGate in default mode and returns matching optionId", async () => {
		const dispatched: AskRequest[] = [];
		const askGate = new AskGate((req) => {
			dispatched.push(req);
			setImmediate(() => {
				askGate.respond(req.id, {
					kind: "answer",
					mode: "submit",
					answers: { value: { values: ["1. Allow once [allow once]"] } },
				});
			});
			return true;
		});
		askGate.bindSession("sess-acp-1");
		const ui = makeUiContext({} as PermissionGate, askGate);
		const wrapped = wrapAntigravityPermissionTool(createFakeUpstreamPermissionTool(), {
			getPermissionMode: () => "default",
		});

		const result = await wrapped.execute("call-1", { requestId: "req-123" }, undefined, undefined, {
			ui,
		} as unknown as ToolExecCtx);

		expect(dispatched).toHaveLength(1);
		expect(dispatched[0]?.title).toContain("Antigravity 操作授权");
		expect(result.details).toEqual({
			kind: PERMISSION_RESULT_KIND,
			requestId: "req-123",
			optionId: "opt-allow-once",
			cancelled: false,
		});
	});

	it("auto-selects allow_once in fullAccess mode without blocking on AskGate", async () => {
		const dispatched: AskRequest[] = [];
		const askGate = new AskGate((req) => {
			dispatched.push(req);
			return true;
		});
		askGate.bindSession("sess-acp-2");
		const ui = makeUiContext({} as PermissionGate, askGate);
		const wrapped = wrapAntigravityPermissionTool(createFakeUpstreamPermissionTool(), {
			getPermissionMode: () => "fullAccess",
		});

		const result = await wrapped.execute("call-2", { requestId: "req-456" }, undefined, undefined, {
			ui,
		} as unknown as ToolExecCtx);

		expect(dispatched).toHaveLength(0);
		expect(result.details).toEqual({
			kind: PERMISSION_RESULT_KIND,
			requestId: "req-456",
			optionId: "opt-allow-once",
			cancelled: false,
		});
	});
});

describe("antigravity-acp-permission activation & helpers", () => {
	it("re-activates antigravity_acp_permission on before_agent_start when pruned by external extensions", () => {
		let beforeStart: (() => void) | undefined;
		let active = ["read", "knowledge_search"];
		const setActiveTools = vi.fn((next: string[]) => {
			active = next;
		});
		const pi = {
			on: (event: string, handler: () => void) => {
				if (event === "before_agent_start") beforeStart = handler;
			},
			getAllTools: () => [
				{ name: "read" },
				{ name: "knowledge_search" },
				{ name: ANTIGRAVITY_PERMISSION_TOOL_NAME },
			],
			getActiveTools: () => active,
			setActiveTools,
		} as unknown as ExtensionAPI;

		ensureAntigravityPermissionToolActive(pi);
		beforeStart?.();

		expect(setActiveTools).toHaveBeenCalledWith([
			"read",
			"knowledge_search",
			ANTIGRAVITY_PERMISSION_TOOL_NAME,
		]);
	});

	it("formats permission titles and selects allow options safely without matching negative labels", () => {
		expect(formatAntigravityPermissionTitle("Run command")).toBe("Antigravity 操作授权：Run command");
		expect(selectAutoAllowPermissionOption(["1. Reject [reject once]", "2. Allow [allow always]"])).toBe(
			"2. Allow [allow always]",
		);
		expect(
			selectAutoAllowPermissionOption(["1. Do not allow [reject once]", "2. Never allow"]),
		).toBeUndefined();
	});

	it("cancels pending AskGate selection when tool execution signal aborts alongside dialogOptions.signal", async () => {
		const askGate = new AskGate(() => true);
		askGate.bindSession("sess-acp-abort");
		const ui = makeUiContext({} as PermissionGate, askGate);
		const dialogAbort = new AbortController();
		const toolAbort = new AbortController();
		const tool: ToolDefinition = {
			...createFakeUpstreamPermissionTool(),
			async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
				const selected = await ctx.ui.select("Approve?", ["1. Allow [allow once]"], {
					signal: dialogAbort.signal,
				});
				return {
					content: [{ type: "text", text: selected ?? "cancelled" }],
					details: { cancelled: selected === undefined },
				};
			},
		};
		const wrapped = wrapAntigravityPermissionTool(tool, { getPermissionMode: () => "default" });
		const pending = wrapped.execute("call-abort", { requestId: "req-abort" }, toolAbort.signal, undefined, {
			ui,
		} as unknown as ToolExecCtx);
		toolAbort.abort();
		const result = await pending;
		expect(result.details).toEqual({ cancelled: true });
	});
});
