// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const pi = vi.hoisted(() => ({ fileAction: vi.fn(async () => null) }));
const listProps = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("../api", () => ({ getPi: () => pi }));
vi.mock("../components/chat/MessageList", () => ({
	MessageList: (props: Record<string, unknown>) => {
		listProps.push(props);
		return null;
	},
}));
vi.mock("./conversation/SidePane", () => ({
	SidePane: () => null,
	SidePaneTabs: () => null,
	SidePaneContent: () => null,
	PaneToggle: () => null,
}));
vi.mock("./blocks/ResearchComposer", () => ({ ResearchComposer: () => null }));
vi.mock("./conversation/SessionMeadow", () => ({ SessionMeadow: () => null }));

import { useContextMenuStore } from "../components/ui/ContextMenu";
import { ConversationBlock } from "./blocks/ConversationBlock";
import { useConfirmStore } from "./confirm-store";
import { DeliverablesSection } from "./conversation/DeliverablesSection";
import { askTrashConfirm } from "./product-confirms";

// T727 review: delivery cards in the V2 conversation (MessageList → DeliverablesSection) had a file menu
// whose "Delete" still used window.confirm. V2 now passes the product dialog down; declining keeps the file.

describe("V2 delivery card delete uses the product dialog", () => {
	const nativeConfirm = vi.fn(() => true);
	afterEach(() => {
		cleanup();
		vi.clearAllMocks();
		vi.unstubAllGlobals();
		listProps.length = 0;
		useConfirmStore.setState({ pending: null });
		useContextMenuStore.setState({ menu: null });
	});

	it("the V2 conversation hands askTrashConfirm to the message list and hides duplicate copy action", () => {
		render(<ConversationBlock />);
		expect(listProps.at(-1)?.confirmTrash).toBe(askTrashConfirm);
		expect(listProps.at(-1)?.showCopyAction).toBe(false);
	});

	it("Delete on a delivery card asks in the product dialog; Cancel keeps the file", async () => {
		vi.stubGlobal("confirm", nativeConfirm);
		render(
			<DeliverablesSection
				sessionId={null}
				files={[{ path: "/p/out/report.pdf", title: "报告" }]}
				confirmTrash={askTrashConfirm}
			/>,
		);
		const remove = () => {
			fireEvent.contextMenu(screen.getByText("报告"));
			const item = useContextMenuStore
				.getState()
				.menu?.groups.flat()
				.find((entry) => entry.id === "delete");
			item?.onSelect?.();
		};
		remove();
		await vi.waitFor(() => expect(useConfirmStore.getState().pending).toMatchObject({ danger: true }));
		useConfirmStore.getState().settle(false);
		await Promise.resolve();
		expect(pi.fileAction).not.toHaveBeenCalled();
		remove();
		await vi.waitFor(() => expect(useConfirmStore.getState().pending).not.toBeNull());
		useConfirmStore.getState().settle(true);
		await vi.waitFor(() =>
			expect(pi.fileAction).toHaveBeenCalledWith("trash", "file:///p/out/report.pdf", null, null),
		);
		expect(nativeConfirm).not.toHaveBeenCalled();
	});
});
