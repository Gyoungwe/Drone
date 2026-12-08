import { expect, it, vi } from "vitest";
import { registerDecisionModelIpc } from "./decision-model";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
const mainFrame = vi.hoisted(() => ({}));
const mainSender = vi.hoisted(() => ({ mainFrame }));
const showSaveDialog = vi.hoisted(() =>
	vi.fn(async () => ({ canceled: false, filePath: "/tmp/jev-export.jsonl" })),
);
const showOpenDialog = vi.hoisted(() =>
	vi.fn(async () => ({ canceled: false, filePaths: ["/tmp/custom-laya"] })),
);
vi.mock("electron", () => ({
	BrowserWindow: {
		fromWebContents: (sender: unknown) => (sender === mainSender ? {} : null),
		getFocusedWindow: () => ({}),
		getAllWindows: () => [{}],
	},
	dialog: { showSaveDialog, showOpenDialog },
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
		points: {
			catalogClassify: true,
			turnRouting: true,
			routineScreening: true,
			recallGate: true,
			recallRerank: true,
			memoryWriteGate: true,
		},
		apiKeySet: false,
		corpusCaptureEnabled: false,
	};
	const stats = { total: 3, withTeacher: 1, withOutcome: 2, byQuestion: { "recall-gate.v1": 3 } };
	const exported = { canceled: false, path: "/tmp/jev-export.jsonl", count: 2, mode: "clean-open" as const };
	const decisionModel = {
		getSettings: vi.fn(async () => view),
		saveSettings: vi.fn(async () => view),
		setApiKey: vi.fn(async () => ({ ...view, apiKeySet: true })),
		clearApiKey: vi.fn(async () => view),
		testConnection: vi.fn(async () => ({ ok: true, enabled: false, latencyMs: 3, model: "jev-1.14.0" })),
		getCorpusStats: vi.fn(async () => stats),
		exportCorpus: vi.fn(async () => exported),
		clearCorpus: vi.fn(async () => ({ cleared: 3 })),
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
	expect(await invoke("decisionModel:getDecisionCorpusStats")).toStrictEqual(stats);
	expect(await invoke("decisionModel:exportDecisionCorpus", "clean-open")).toStrictEqual(exported);
	expect(decisionModel.exportCorpus).toHaveBeenCalledExactlyOnceWith("clean-open", "/tmp/jev-export.jsonl");
	expect(await invoke("decisionModel:clearDecisionCorpus")).toStrictEqual({ cleared: 3 });
});

it("dispatches pending memory proposals and decision outcome resolution", async () => {
	const decisionModel = {
		getSettings: vi.fn(),
		saveSettings: vi.fn(),
		setApiKey: vi.fn(),
		clearApiKey: vi.fn(),
		testConnection: vi.fn(),
		getCorpusStats: vi.fn(),
		exportCorpus: vi.fn(),
		clearCorpus: vi.fn(),
	};
	const proposal = {
		sessionId: "s-1",
		cwd: "/work/rna",
		traceId: "trace-mem-1",
		worthMemory: true,
		worthVault: false,
		createdAt: 1_700_000_000_000,
	};
	const decisionFeedback = {
		listPendingMemoryProposals: vi.fn(() => [proposal]),
		resolveDecisionOutcome: vi.fn(async () => true),
	};
	registerDecisionModelIpc({ decisionModel, decisionFeedback });

	expect(await invoke("decisionModel:listPendingMemoryProposals")).toStrictEqual([proposal]);
	expect(
		await invoke("decisionModel:resolveDecisionOutcome", {
			question: "memory-write-gate.v1",
			traceId: "trace-mem-1",
			userAction: "accepted",
		}),
	).toStrictEqual({ recorded: true });
	expect(decisionFeedback.resolveDecisionOutcome).toHaveBeenCalledExactlyOnceWith(
		"memory-write-gate.v1",
		"trace-mem-1",
		{ userAction: "accepted" },
	);
});

it("rejects invalid settings before they reach the service", async () => {
	const decisionModel = {
		getSettings: vi.fn(),
		saveSettings: vi.fn(),
		setApiKey: vi.fn(),
		clearApiKey: vi.fn(),
		testConnection: vi.fn(),
		getCorpusStats: vi.fn(),
		exportCorpus: vi.fn(),
		clearCorpus: vi.fn(),
	};
	registerDecisionModelIpc({ decisionModel });
	const result = await invoke("decisionModel:saveDecisionModelSettings", {
		enabled: true,
		baseUrl: "https://api.typesafe.ai/v1/",
	});
	expect(result).toMatchObject({ code: "invalid_arguments" });
	expect(decisionModel.saveSettings).not.toHaveBeenCalled();
});

it("fails closed on invalid resolveDecisionOutcome arguments before reaching decisionFeedback", async () => {
	const decisionModel = {
		getSettings: vi.fn(),
		saveSettings: vi.fn(),
		setApiKey: vi.fn(),
		clearApiKey: vi.fn(),
		testConnection: vi.fn(),
		getCorpusStats: vi.fn(),
		exportCorpus: vi.fn(),
		clearCorpus: vi.fn(),
	};
	const decisionFeedback = {
		listPendingMemoryProposals: vi.fn(() => []),
		resolveDecisionOutcome: vi.fn(async () => true),
	};
	registerDecisionModelIpc({ decisionModel, decisionFeedback });

	const badPayloads: unknown[] = [
		{ question: "recall-gate.v1", traceId: "trace-1", userAction: "accepted" },
		{ question: "memory-write-gate.v1", traceId: "", userAction: "accepted" },
		{ question: "memory-write-gate.v1", traceId: "   ", userAction: "accepted" },
		{ question: "memory-write-gate.v1", traceId: "trace\n1", userAction: "accepted" },
		{ question: "bot-dispatch.v1", traceId: "trace-1", userAction: "invalid-action" },
		{ question: "bot-dispatch.v1", traceId: "trace-1", userAction: "overridden", targetRoute: "   " },
	];
	for (const payload of badPayloads) {
		expect(await invoke("decisionModel:resolveDecisionOutcome", payload)).toMatchObject({
			code: "invalid_arguments",
		});
	}
	expect(decisionFeedback.resolveDecisionOutcome).not.toHaveBeenCalled();
});

it("dispatches local Laya install, cancel, uninstall, import (with dialog fallback), and progress forwarding", async () => {
	const decisionModel = {
		getSettings: vi.fn(),
		saveSettings: vi.fn(),
		setApiKey: vi.fn(),
		clearApiKey: vi.fn(),
		testConnection: vi.fn(),
		getCorpusStats: vi.fn(),
		exportCorpus: vi.fn(),
		clearCorpus: vi.fn(),
	};
	const readyStatus = {
		installed: true,
		runtimeReady: true,
		platformSupported: true,
		modelId: "drone-laya-zh-en-v1",
		modelSource: "builtin-hf" as const,
		modelDir: "/tmp/models/drone-laya-zh-en-v1",
		diskBytes: 1234,
		state: "ready-idle" as const,
	};
	let progressCb: ((s: typeof readyStatus) => void) | undefined;
	const localLaya = {
		getStatus: vi.fn(async () => readyStatus),
		install: vi.fn(async () => readyStatus),
		cancel: vi.fn(async () => undefined),
		uninstall: vi.fn(async () => ({ ...readyStatus, installed: false, state: "not-installed" as const })),
		importLocalModelDir: vi.fn(async (dir: string) => ({
			...readyStatus,
			modelSource: "custom-local" as const,
			modelDir: dir,
		})),
		onProgress: vi.fn((cb: (s: typeof readyStatus) => void) => {
			progressCb = cb;
			return vi.fn();
		}),
	};
	const send = vi.fn();
	const dispose = registerDecisionModelIpc({ decisionModel, localLaya }, send);

	expect(await invoke("decisionModel:installLocalLayaModel")).toStrictEqual(readyStatus);
	expect(await invoke("decisionModel:cancelLocalLayaInstall")).toBeUndefined();
	expect(localLaya.cancel).toHaveBeenCalledTimes(1);
	expect(await invoke("decisionModel:uninstallLocalLayaModel")).toMatchObject({ installed: false });

	expect(await invoke("decisionModel:importLocalLayaModel", "/explicit/model")).toMatchObject({
		modelSource: "custom-local",
		modelDir: "/explicit/model",
	});
	showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ["/picked/model"] });
	expect(await invoke("decisionModel:importLocalLayaModel")).toMatchObject({
		modelSource: "custom-local",
		modelDir: "/picked/model",
	});
	showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
	expect(await invoke("decisionModel:importLocalLayaModel")).toStrictEqual(readyStatus);

	progressCb?.(readyStatus);
	expect(send).toHaveBeenCalledExactlyOnceWith("decisionModel:localLayaProgress", readyStatus);
	dispose();
});
