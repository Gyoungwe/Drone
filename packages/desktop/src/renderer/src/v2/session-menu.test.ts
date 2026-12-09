// @vitest-environment jsdom
import type { SessionMeta } from "@drone/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useContextMenuStore } from "../components/ui/ContextMenu";
import { useProjectsStore } from "../stores/projects";
import { useSessionsStore } from "../stores/sessions";
import { useConfirmStore } from "./confirm-store";
import { archiveSidebarSession, buildSidebarSessionMenu, renameSidebarSession } from "./session-menu";

const t = ((key: string) => key) as Parameters<typeof buildSidebarSessionMenu>[1];

const target: SessionMeta = {
	sessionId: "s-old",
	sessionFile: "/sessions/s-old.jsonl",
	cwd: "/work",
	name: "旧名字",
	active: false,
	messageCount: 3,
	createdAt: 1,
};

const setSessionName = vi.fn(async (_id: string, _name: string) => undefined);

beforeEach(() => {
	vi.stubGlobal("pi", { setSessionName });
	useProjectsStore.setState({ allSessions: [target] });
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	setSessionName.mockClear();
});

function menuItem(id: string) {
	const found = buildSidebarSessionMenu(target, t)
		.flat()
		.find((item) => item.id === id);
	if (!found) throw new Error(`missing menu item ${id}`);
	return found;
}

function stubSessions(openOk: boolean) {
	const calls: string[] = [];
	useSessionsStore.setState({
		sessions: [],
		activeSessionId: "s-current",
		openFromHistory: async (file: string) => {
			calls.push(`open:${file}`);
			if (openOk) useSessionsStore.setState({ activeSessionId: "s-old" });
		},
		closeSession: async (id: string) => {
			calls.push(`close:${id}`);
		},
		switchSession: (id: string) => {
			calls.push(`switch:${id}`);
		},
	});
	return calls;
}

describe("buildSidebarSessionMenu", () => {
	it("offers open, rename, move and a separated danger delete", () => {
		const groups = buildSidebarSessionMenu(target, t);
		expect(groups.map((g) => g.map((i) => i.id))).toEqual([
			["open", "rename"],
			["move", "archive"],
			["delete"],
		]);
		expect(groups[2]?.[0]?.danger).toBe(true);
	});

	it("disables every action for an unsaved session", () => {
		const groups = buildSidebarSessionMenu({ ...target, sessionFile: undefined }, t);
		expect(groups.flat().every((item) => item.disabled)).toBe(true);
	});

	it("rename opens the text prompt prefilled with the current name", () => {
		menuItem("rename").onSelect();
		expect(useContextMenuStore.getState().prompt?.initial).toBe("旧名字");
		useContextMenuStore.getState().closePrompt();
	});

	it("delete asks through the V2 confirm dialog and only deletes when confirmed", async () => {
		const deleteSession = vi.fn(async () => undefined);
		useProjectsStore.setState({ deleteSession });
		const del = menuItem("delete");

		del.onSelect();
		expect(useConfirmStore.getState().pending?.danger).toBe(true);
		useConfirmStore.getState().settle(false);
		await Promise.resolve();
		expect(deleteSession).not.toHaveBeenCalled();

		del.onSelect();
		useConfirmStore.getState().settle(true);
		await vi.waitFor(() => expect(deleteSession).toHaveBeenCalledWith(target));
	});
});

describe("renameSidebarSession", () => {
	it("loads a closed session, renames it, then closes it and returns to the previous session", async () => {
		const calls = stubSessions(true);
		await renameSidebarSession(target, "  新名字 ");

		expect(setSessionName).toHaveBeenCalledWith("s-old", "新名字");
		expect(calls).toEqual(["open:/sessions/s-old.jsonl", "close:s-old", "switch:s-current"]);
		expect(useProjectsStore.getState().allSessions[0]?.name).toBe("新名字");
	});

	it("does not rename when loading the session failed", async () => {
		const calls = stubSessions(false);
		await renameSidebarSession(target, "新名字");

		expect(setSessionName).not.toHaveBeenCalled();
		expect(calls).toEqual(["open:/sessions/s-old.jsonl"]);
	});

	it("ignores blank or unchanged names", async () => {
		const calls = stubSessions(true);
		await renameSidebarSession(target, "   ");
		await renameSidebarSession(target, "旧名字");
		expect(calls).toEqual([]);
	});
});

describe("archiveSidebarSession", () => {
	it("closes the session if it is currently open when archived", async () => {
		const archiveSession = vi.fn(async () => undefined);
		const closeSession = vi.fn(async () => undefined);
		vi.stubGlobal("pi", { setSessionName, archiveSession });
		useSessionsStore.setState({
			sessions: [target],
			activeSessionId: target.sessionId,
			closeSession,
		});
		await archiveSidebarSession(target);
		expect(archiveSession).toHaveBeenCalledWith(target.sessionId);
		expect(closeSession).toHaveBeenCalledWith(target.sessionId);
		expect(useProjectsStore.getState().allSessions[0]?.archived).toBe(true);
	});
});
