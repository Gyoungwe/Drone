import { expect, it, vi } from "vitest";
import { registerDecisionModelIpc } from "./decision-model";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
const mainFrame = vi.hoisted(() => ({}));
const mainSender = vi.hoisted(() => ({ mainFrame }));
vi.mock("electron", () => ({
	BrowserWindow: {
		fromWebContents: (sender: unknown) => (sender === mainSender ? {} : null),
	},
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
		removeHandler: vi.fn(),
	},
}));

function invoke(channel: string, ...args: unknown[]) {
	const handler = handlers.get(channel);
	if (!handler) throw new Error(`Test IPC handler was not registered: ${channel}`);
	return handler({ sender: mainSender, senderFrame: mainFrame }, ...args);
}

it("dispatches each decision model method with the exact service arguments", async () => {
	const view = {
		enabled: false,
		points: { catalogClassify: true, turnRouting: true, routineScreening: true },
		apiKeySet: false,
	};
	const decisionModel = {
		getSettings: vi.fn(async () => view),
		saveSettings: vi.fn(async () => view),
		setApiKey: vi.fn(async () => ({ ...view, apiKeySet: true })),
		clearApiKey: vi.fn(async () => view),
		testConnection: vi.fn(async () => ({ ok: true, enabled: false, latencyMs: 3, model: "jev-1.14.0" })),
	};
	registerDecisionModelIpc({ decisionModel });
	const input = { enabled: true };

	expect(await invoke("decisionModel:getDecisionModelSettings")).toStrictEqual(view);
	expect(await invoke("decisionModel:saveDecisionModelSettings", input)).toStrictEqual(view);
	expect(decisionModel.saveSettings).toHaveBeenCalledExactlyOnceWith(input);
	expect(await invoke("decisionModel:setDecisionModelApiKey", "sk-1")).toStrictEqual({
		...view,
		apiKeySet: true,
	});
	expect(decisionModel.setApiKey).toHaveBeenCalledExactlyOnceWith("sk-1");
	expect(await invoke("decisionModel:clearDecisionModelApiKey")).toStrictEqual(view);
	expect(await invoke("decisionModel:testDecisionModelConnection")).toStrictEqual({
		ok: true,
		enabled: false,
		latencyMs: 3,
		model: "jev-1.14.0",
	});
});

it("rejects invalid settings before they reach the service", async () => {
	const decisionModel = {
		getSettings: vi.fn(),
		saveSettings: vi.fn(),
		setApiKey: vi.fn(),
		clearApiKey: vi.fn(),
		testConnection: vi.fn(),
	};
	registerDecisionModelIpc({ decisionModel });
	const result = await invoke("decisionModel:saveDecisionModelSettings", {
		enabled: true,
		baseUrl: "https://api.typesafe.ai/v1/",
	});
	expect(result).toMatchObject({ code: "invalid_arguments" });
	expect(decisionModel.saveSettings).not.toHaveBeenCalled();
});
