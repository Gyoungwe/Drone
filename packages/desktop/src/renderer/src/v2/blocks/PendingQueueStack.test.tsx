// @vitest-environment jsdom
import type { PendingQueueItem } from "@drone/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { PendingQueueStack } from "./PendingQueueStack";
import { SteeringBubble } from "./SteeringBubble";

const makeItem = (overrides: Partial<PendingQueueItem> & { id: string; text: string }): PendingQueueItem => ({
	kind: "followUp",
	pendingOrder: 0,
	createdAt: 1000,
	...overrides,
});

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
});

afterEach(() => {
	cleanup();
});

const expectIconActionWithTooltip = (btn: HTMLElement, tip: string) => {
	expect(btn.classList.contains("is-icon-only")).toBe(true);
	expect(btn.getAttribute("aria-label")).toBe(tip);
	const tooltip = btn.parentElement?.querySelector('[role="tooltip"]');
	expect(tooltip?.textContent).toBe(tip);
};

describe("PendingQueueStack", () => {
	it("renders single item without collapse toggle but preserves alignment slot", () => {
		const onAction = vi.fn();
		render(
			<PendingQueueStack
				items={[makeItem({ id: "q-1", text: "Single queued task", attachmentCount: 2 })]}
				onAction={onAction}
			/>,
		);

		expect(screen.queryByTestId("pending-queue-toggle")).toBeNull();
		expect(screen.getByTestId("pending-queue-toggle-slot")).toBeTruthy();
		expect(screen.getByTestId("pending-queue-attachment-tag").textContent).toContain("2");
		expect(screen.queryAllByTestId("pending-queue-under-card")).toHaveLength(0);

		fireEvent.click(screen.getByTestId("pending-queue-steer"));
		expect(onAction).toHaveBeenCalledWith("q-1", "steer");
	});

	it("collapses 3 items by default with aria-hidden under-cards that render no body text", () => {
		const onAction = vi.fn();
		const items: PendingQueueItem[] = [
			makeItem({ id: "q-1", text: "First visible prompt", pendingOrder: 0 }),
			makeItem({ id: "q-2", text: "Second hidden prompt", pendingOrder: 1 }),
			makeItem({ id: "q-3", text: "Third hidden prompt", pendingOrder: 2 }),
		];
		render(<PendingQueueStack items={items} onAction={onAction} />);

		expect(screen.getAllByTestId("pending-queue-card")).toHaveLength(1);
		expect(screen.getByText("First visible prompt")).toBeTruthy();
		expect(screen.queryByText("Second hidden prompt")).toBeNull();
		expect(screen.queryByText("Third hidden prompt")).toBeNull();

		const underCards = screen.getAllByTestId("pending-queue-under-card");
		expect(underCards).toHaveLength(2);
		for (const card of underCards) {
			expect(card.getAttribute("aria-hidden")).toBe("true");
			expect(card.textContent).toBe("");
			expect(card.querySelectorAll("button, [tabindex='0']")).toHaveLength(0);
		}
	});
});

describe("PendingQueueStack icon actions and tooltips", () => {
	it("renders Hugeicons icon-only buttons with tooltips and zero hand-drawn polyline", () => {
		const items: PendingQueueItem[] = [
			makeItem({ id: "q-steer", kind: "steer", text: "Urgent steer", pendingOrder: 1 }),
			makeItem({ id: "q-2", kind: "followUp", text: "Follow-up A", pendingOrder: 0 }),
			makeItem({ id: "q-3", kind: "followUp", text: "Follow-up B", pendingOrder: 2 }),
		];
		const { container } = render(<PendingQueueStack items={items} onAction={vi.fn()} />);

		expect(container.querySelectorAll("polyline")).toHaveLength(0);

		const toggle = screen.getByTestId("pending-queue-toggle");
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(toggle.classList.contains("is-icon-only")).toBe(true);
		fireEvent.click(toggle);
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(screen.getAllByTestId("pending-queue-card")).toHaveLength(3);

		expectIconActionWithTooltip(screen.getByTestId("pending-queue-unsteer"), "撤回引导（退回待发队列）");
		for (const btn of screen.getAllByTestId("pending-queue-steer")) {
			expectIconActionWithTooltip(btn, "提前引导（下一步插入）");
		}
		for (const btn of screen.getAllByTestId("pending-queue-takeback")) {
			expectIconActionWithTooltip(btn, "取回输入框编辑");
		}
		for (const btn of screen.getAllByTestId("pending-queue-delete")) {
			expectIconActionWithTooltip(btn, "删除此条待发消息");
		}
	});

	it("expands to show all 3 cards and dispatches steer / unsteer / takeBack / delete actions", () => {
		const onAction = vi.fn();
		const items: PendingQueueItem[] = [
			makeItem({ id: "q-steer", kind: "steer", text: "Urgent steer", pendingOrder: 1 }),
			makeItem({ id: "q-2", kind: "followUp", text: "Follow-up A", pendingOrder: 0 }),
			makeItem({ id: "q-3", kind: "followUp", text: "Follow-up B", pendingOrder: 2 }),
		];
		render(<PendingQueueStack items={items} onAction={onAction} />);

		fireEvent.click(screen.getByTestId("pending-queue-toggle"));
		fireEvent.click(screen.getByTestId("pending-queue-unsteer"));
		expect(onAction).toHaveBeenCalledWith("q-steer", "unsteer");

		const steerFirst = screen.getAllByTestId("pending-queue-steer")[0];
		if (steerFirst) fireEvent.click(steerFirst);
		expect(onAction).toHaveBeenCalledWith("q-2", "steer");

		const takeBackSecond = screen.getAllByTestId("pending-queue-takeback")[1];
		if (takeBackSecond) fireEvent.click(takeBackSecond);
		expect(onAction).toHaveBeenCalledWith("q-2", "takeBack");

		const deleteThird = screen.getAllByTestId("pending-queue-delete")[2];
		if (deleteThird) fireEvent.click(deleteThird);
		expect(onAction).toHaveBeenCalledWith("q-3", "delete");
	});
});

describe("SteeringBubble", () => {
	it("appears when a steer item is pending and disappears once delivered", () => {
		const steerItem = makeItem({ id: "q-s", kind: "steer", text: "Switch to FDR < 0.01" });
		const followItem = makeItem({ id: "q-f", kind: "followUp", text: "Then export table" });

		const { rerender } = render(<SteeringBubble items={[steerItem, followItem]} />);
		const bubble = screen.getByTestId("steering-bubble");
		expect(bubble.textContent).toContain("Switch to FDR < 0.01");
		expect(bubble.textContent).not.toContain("Then export table");

		// Once steer item enters model context, queue_update drops it -> bubble disappears cleanly
		rerender(<SteeringBubble items={[followItem]} />);
		expect(screen.queryByTestId("steering-bubble")).toBeNull();
	});
});
