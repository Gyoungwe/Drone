import type { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

interface MockPromptWindow extends EventEmitter {
	webContents: EventEmitter & { setWindowOpenHandler: ReturnType<typeof vi.fn> };
	show: ReturnType<typeof vi.fn>;
	close: ReturnType<typeof vi.fn>;
	loadURL: ReturnType<typeof vi.fn>;
	isDestroyed: ReturnType<typeof vi.fn>;
	destroyNow: () => void;
}

const state = vi.hoisted(() => ({
	instances: [] as Array<{ window: MockPromptWindow; options: Record<string, unknown> }>,
}));

vi.mock("electron", async () => {
	const { EventEmitter: EE } = await import("node:events");
	function MockBrowserWindow(options: Record<string, unknown>) {
		let destroyed = false;
		const emitter = new EE();
		const win = Object.assign(emitter, {
			webContents: Object.assign(new EE(), { setWindowOpenHandler: vi.fn() }),
			show: vi.fn(),
			close: vi.fn(() => {
				// Real macOS modal sheets close asynchronously and emit "closed" after dismissal finishes.
			}),
			loadURL: vi.fn(async () => undefined),
			isDestroyed: vi.fn(() => destroyed),
			destroyNow() {
				if (destroyed) return;
				destroyed = true;
				emitter.emit("closed");
			},
		}) as unknown as MockPromptWindow;
		state.instances.push({ window: win, options });
		return win;
	}

	return {
		BrowserWindow: MockBrowserWindow,
		nativeTheme: { shouldUseDarkColors: false },
	};
});

import type { BrowserWindow } from "electron";
import { openHostPrompt } from "./host-prompt-window";

const REQUEST = {
	kind: "插件后台权限",
	title: "Allow network access?",
	detail: "Plugin wants to reach api.example.test",
	approve: "Allow",
	deny: "Deny",
	hint: "Close or press Esc to deny",
};

function mockParent(destroyed = false) {
	return { isDestroyed: () => destroyed } as unknown as BrowserWindow;
}

afterEach(() => {
	state.instances.length = 0;
});

describe("openHostPrompt security and sheet-queue discipline", () => {
	it("waits for the modal window to finish closing before resolving so queued macOS sheets never overlap", async () => {
		const pending = openHostPrompt(mockParent(), REQUEST);
		const prompt = state.instances[0]?.window;
		if (!prompt) throw new Error("expected prompt BrowserWindow");
		const loadUrl = prompt.loadURL.mock.calls[0]?.[0] as string;
		const nonceMatch = decodeURIComponent(loadUrl).match(/drone-host-prompt:\/\/([^/]+)\/allow/u);
		const nonce = nonceMatch?.[1];
		expect(nonce).toBeTruthy();

		let resolved: boolean | undefined;
		void pending.then((value) => {
			resolved = value;
		});

		const navEvent = { preventDefault: vi.fn() };
		prompt.webContents.emit("will-navigate", navEvent, `drone-host-prompt://${nonce}/allow`);
		await Promise.resolve();
		await Promise.resolve();

		expect(navEvent.preventDefault).toHaveBeenCalledTimes(1);
		expect(prompt.close).toHaveBeenCalledTimes(1);
		// Must NOT resolve until the modal sheet has actually emitted "closed".
		expect(resolved).toBeUndefined();

		prompt.destroyNow();
		expect(await pending).toBe(true);
	});

	it("returns false immediately without creating a window when signal is pre-aborted or parent is destroyed", async () => {
		const controller = new AbortController();
		controller.abort();
		expect(await openHostPrompt(mockParent(), REQUEST, controller.signal)).toBe(false);
		expect(await openHostPrompt(mockParent(true), REQUEST)).toBe(false);
		expect(state.instances).toHaveLength(0);
	});

	it("fails closed on did-fail-load, render-process-gone, and will-redirect", async () => {
		const p1 = openHostPrompt(mockParent(), REQUEST);
		const w1 = state.instances[0]?.window;
		w1?.webContents.emit("did-fail-load", {}, -2, "FAILED");
		w1?.destroyNow();
		expect(await p1).toBe(false);

		const p2 = openHostPrompt(mockParent(), REQUEST);
		const w2 = state.instances[1]?.window;
		w2?.webContents.emit("render-process-gone", {}, { reason: "crashed" });
		w2?.destroyNow();
		expect(await p2).toBe(false);

		const p3 = openHostPrompt(mockParent(), REQUEST);
		const w3 = state.instances[2]?.window;
		const redirectEvent = { preventDefault: vi.fn() };
		w3?.webContents.emit("will-redirect", redirectEvent, "https://evil.example/");
		w3?.destroyNow();
		expect(redirectEvent.preventDefault).toHaveBeenCalledTimes(1);
		expect(await p3).toBe(false);
	});
});
