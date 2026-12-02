// @vitest-environment jsdom
import type { BotSummary, PermissionRequest, PiApi } from "@drone/shared";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bot, detailOf } from "../../components/bots/fixtures/bot-fixtures";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { PermissionCard } from "./PermissionCard";

vi.hoisted(() => {
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		value: () => ({
			matches: false,
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
		}),
	});
});
vi.stubGlobal("React", React);

const DIGEST = "e".repeat(64);
const PATH = "/work/p/.pi/agents/literature.md";
const SHARED = "它和已有的 bot「文献」用的是同一个编号，它会沿用那个 bot 的记忆权限";

function request(): PermissionRequest {
	return {
		id: "perm-s1-9",
		sessionId: "s1",
		kind: "bot-definition",
		title: `Run bot "文献（项目版）" from its definition file? (${DIGEST.slice(0, 12)})`,
		message: [`File: ${PATH}`, `Content SHA-256: ${DIGEST}`].join("\n"),
	};
}

/** 项目里的定义（编号 projectId）待确认；全局名册里有自带的文献 bot。 */
function stubPi(projectId: string, overrides: Partial<BotSummary> = {}) {
	const pending = bot(projectId, {
		name: "文献（项目版）",
		source: "project",
		approval: "pending",
		state: "unapproved",
		digest: DIGEST,
		path: PATH,
		...overrides,
	});
	const builtin = bot("literature", { name: "文献", path: "/app/bots/literature.md" });
	vi.stubGlobal("pi", {
		respondPermission: vi.fn<PiApi["respondPermission"]>(async () => undefined),
		listBots: vi.fn<PiApi["listBots"]>(async (scope) => (scope.cwd ? [pending] : [builtin])),
		getBot: vi.fn<PiApi["getBot"]>(async () => detailOf(pending, "岗位说明")),
	} satisfies Partial<PiApi>);
}

async function dockText(): Promise<string> {
	render(<PermissionCard sessionId="s1" />);
	act(() => useTranscriptStore.getState().addPermission("s1", request()));
	const dialog = screen.getByRole("dialog");
	await within(dialog).findByRole("region", { name: "岗位说明正文" });
	await waitFor(() => expect(screen.getByTestId("bot-confirm-preview")).toBeTruthy());
	return dialog.textContent ?? "";
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ sessions: [{ sessionId: "s1", cwd: "/work/p" }] as never });
	useTranscriptStore.setState({ bySession: {} });
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("bot confirmation: same number as an existing bot", () => {
	it("says it will take over that bot's memory rights when the number is shared", async () => {
		stubPi("literature");
		expect(await dockText()).toContain(SHARED);
	});

	it("says it too for a user copy that overrides a built-in bot", async () => {
		stubPi("literature", { name: "文献", source: "user", overridesBuiltin: true });
		expect(await dockText()).toContain("会沿用那个 bot 的记忆权限");
	});

	it("says nothing about memory rights when the number is new", async () => {
		stubPi("bot-0123456789abcdef");
		const text = await dockText();
		expect(text).toContain("岗位说明");
		expect(text).not.toContain("记忆权限");
	});
});
