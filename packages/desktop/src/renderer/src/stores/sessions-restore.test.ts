import type { SessionMeta } from "@drone/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** 重启恢复（restoreTabs 逐个打开上次的会话，可能十几秒）与用户新建会话的竞态 */
const piMock = vi.hoisted(() => ({
	createSession: vi.fn(),
	saveTabs: vi.fn(() => Promise.resolve()),
	ensureProjectTrust: vi.fn(() => Promise.resolve(true)),
	loadTabs: vi.fn(),
	openSession: vi.fn(),
	getSessionMessages: vi.fn(() => Promise.resolve([])),
	getFollowUpMessages: vi.fn(() => Promise.resolve([])),
	getTodos: vi.fn(() => Promise.resolve([])),
	getPermissionMode: vi.fn(() => Promise.resolve("default" as const)),
}));
vi.mock("../api", () => ({ getPi: () => piMock }));

import { useSessionsStore } from "./sessions";

const realMeta = (sessionId: string, cwd: string): SessionMeta => ({
	sessionId,
	cwd,
	sessionFile: `/tmp/${sessionId}.jsonl`,
	active: true,
	messageCount: 0,
	createdAt: 1,
});

beforeEach(() => {
	vi.clearAllMocks();
	useSessionsStore.setState({ sessions: [], activeSessionId: null, cwd: null });
});

describe("重启恢复与新建会话的竞态", () => {
	it("createSession 返回新会话 id", async () => {
		piMock.createSession.mockResolvedValueOnce(realMeta("real-new", "/proj/a"));
		await expect(useSessionsStore.getState().createSession("/proj/a")).resolves.toBe("real-new");
	});

	it("恢复上次会话时，用户已新建的会话保持当前，不被抢回旧会话", async () => {
		let release: () => void = () => undefined;
		piMock.loadTabs.mockResolvedValueOnce({ files: ["/tmp/old.jsonl"], activeFile: "/tmp/old.jsonl" });
		piMock.openSession.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = () => resolve({ ...realMeta("real-old", "/proj/a"), sessionFile: "/tmp/old.jsonl" });
				}),
		);
		const restoring = useSessionsStore.getState().restoreTabs();
		piMock.createSession.mockResolvedValueOnce(realMeta("real-new", "/proj/a"));
		await useSessionsStore.getState().createSession("/proj/a");
		await vi.waitFor(() => expect(piMock.openSession).toHaveBeenCalled());
		release();
		await restoring;
		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBe("real-new");
		expect(state.sessions.map((s) => s.sessionId)).toEqual(["real-new", "real-old"]);
	});
});
