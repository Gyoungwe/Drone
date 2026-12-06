import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	fromWebContents: vi.fn(),
	openInstitutionalLoginWindow: vi.fn(),
	openInstitutionalUrlInWindow: vi.fn(),
	setInstitutionalBrowserPort: vi.fn(),
}));

vi.mock("electron", () => ({
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
			mocks.handlers.set(channel, handler),
		removeHandler: vi.fn(),
	},
	BrowserWindow: { fromWebContents: mocks.fromWebContents },
}));

vi.mock("@drone/backend", () => ({
	openInstitutionalLoginWindow: mocks.openInstitutionalLoginWindow,
	openInstitutionalUrlInWindow: mocks.openInstitutionalUrlInWindow,
	setInstitutionalBrowserPort: mocks.setInstitutionalBrowserPort,
}));

import { channelOf, InstitutionalContract } from "@drone/shared";
import { registerInstitutionalIpc } from "./institutional";

function handlerFor(method: keyof typeof InstitutionalContract.methods) {
	const channel = channelOf(InstitutionalContract, method);
	const handler = mocks.handlers.get(channel);
	if (!handler) throw new Error(`Missing IPC handler for ${channel}`);
	return handler;
}

const status = {
	config: { version: 1, autoDownloadEnabled: true, perTaskLimit: 20 },
	session: { cookiesCount: 0, hasSessionCookies: false, partition: "persist:drone-institutional" },
	loggedIn: false,
	electronAvailable: true,
} as const;

function createServiceMock() {
	return {
		getStatus: vi.fn(async () => status),
		saveConfig: vi.fn(async () => status),
		clear: vi.fn(async () => status),
		testAccess: vi.fn(async () => ({
			url: "https://example.edu",
			status: 200,
			ok: true,
			via: "institutional_session" as const,
		})),
	};
}

describe("registerInstitutionalIpc", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		vi.clearAllMocks();
		mocks.openInstitutionalLoginWindow.mockResolvedValue({ url: "https://login.example.edu" });
		mocks.openInstitutionalUrlInWindow.mockResolvedValue({ url: "https://example.edu" });
		mocks.fromWebContents.mockReturnValue({});
	});

	it("routes methods through InstitutionalContract", async () => {
		const service = createServiceMock();
		registerInstitutionalIpc({ institutional: service });
		const mainFrame = {};
		const event = { sender: { mainFrame }, senderFrame: mainFrame };

		expect(await handlerFor("getStatus")({})).toEqual(status);
		expect(await handlerFor("saveConfig")(event, { institutionName: "Example" })).toEqual(status);
		expect(await handlerFor("openLogin")(event)).toEqual({
			url: "https://login.example.edu",
		});
		expect(await handlerFor("testAccess")(event, "https://example.edu")).toMatchObject({
			ok: true,
		});
		expect(service.saveConfig).toHaveBeenCalledWith({ institutionName: "Example" });
		expect(mocks.openInstitutionalLoginWindow).toHaveBeenCalledWith(undefined);
	});

	it("rejects invalid arguments before invoking the implementation", async () => {
		const service = createServiceMock();
		registerInstitutionalIpc({ institutional: service });
		const mainFrame = {};
		const event = { sender: { mainFrame }, senderFrame: mainFrame };
		const invalid = await handlerFor("testAccess")(event, 42);
		expect(invalid).toMatchObject({ code: "invalid_arguments", severity: "error" });
		expect(service.testAccess).not.toHaveBeenCalled();
	});

	it("keeps main-frame protection for mutating and navigation methods", async () => {
		registerInstitutionalIpc({ institutional: createServiceMock() });
		mocks.fromWebContents.mockReturnValue(null);
		await expect(
			handlerFor("openUrl")({ sender: {}, senderFrame: null }, "https://example.edu"),
		).rejects.toThrow("requires main frame");
		expect(mocks.openInstitutionalUrlInWindow).not.toHaveBeenCalled();
	});

	it("exposes the same contract channels", () => {
		registerInstitutionalIpc({ institutional: createServiceMock() });
		for (const method of Object.keys(InstitutionalContract.methods)) {
			expect(mocks.handlers.has(`institutional:${method}`)).toBe(true);
		}
	});
});
