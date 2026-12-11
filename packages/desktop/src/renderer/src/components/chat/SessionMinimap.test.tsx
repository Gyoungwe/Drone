// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expandWindowToIncludeRow, type MinimapTurn } from "./message-window";
import { SessionMinimap } from "./SessionMinimap";

function makeTurns(count: number): MinimapTurn[] {
	return Array.from({ length: count }, (_, idx) => ({
		turnIndex: idx,
		rowIndex: idx * 2,
		rowKey: `u-${idx}`,
		preview: `Research prompt ${idx + 1}`,
		timestamp: 1000 + idx,
	}));
}

describe("SessionMinimap", () => {
	afterEach(() => {
		cleanup();
	});

	it("hides completely when user turns < 3", () => {
		const { container } = render(
			<SessionMinimap turns={makeTurns(2)} activeTurnIndex={0} onSelectTurn={vi.fn()} />,
		);
		expect(container.querySelector("[data-testid='session-minimap']")).toBeNull();
	});

	it("renders one tick per turn when turns >= 3 and marks active turn with aria-current", () => {
		const turns = makeTurns(4);
		render(<SessionMinimap turns={turns} activeTurnIndex={2} onSelectTurn={vi.fn()} />);

		expect(screen.getByTestId("session-minimap")).toBeTruthy();
		expect(screen.getByTestId("minimap-tick-0").getAttribute("aria-current")).toBeNull();
		expect(screen.getByTestId("minimap-tick-2").getAttribute("aria-current")).toBe("true");
		expect(screen.getByTestId("minimap-tick-3")).toBeTruthy();
	});

	it("shows hover preview with turn index and plain-text summary", () => {
		const turns = makeTurns(3);
		render(<SessionMinimap turns={turns} activeTurnIndex={0} onSelectTurn={vi.fn()} />);

		fireEvent.mouseEnter(screen.getByTestId("minimap-tick-1"));
		const preview = screen.getByTestId("session-minimap-preview");
		expect(preview.textContent).toContain("Research prompt 2");
		expect(preview.querySelector("time")?.dateTime).toBe(new Date(turns[1]?.timestamp ?? 0).toISOString());
		expect(screen.getByTestId("minimap-tick-1").getAttribute("aria-label")).toContain("Turn 2");

		fireEvent.mouseLeave(screen.getByTestId("session-minimap"));
		expect(screen.queryByTestId("session-minimap-preview")).toBeNull();
	});

	it("selects turn on click and expands window for unmounted historical turn", () => {
		const turns = makeTurns(60); // 120 rows total; turn 0 is at rowIndex 0 (outside latest 40 rows)
		let mounted = 40;
		const onSelectTurn = vi.fn((turn: MinimapTurn) => {
			mounted = expandWindowToIncludeRow(120, mounted, turn.rowIndex);
		});

		render(<SessionMinimap turns={turns} activeTurnIndex={59} onSelectTurn={onSelectTurn} />);
		fireEvent.click(screen.getByTestId("minimap-tick-0"));

		expect(onSelectTurn).toHaveBeenCalledWith(turns[0]);
		expect(mounted).toBe(120);
	});

	it("navigates turns with Alt+ArrowUp and Alt+ArrowDown but ignores events inside inputs", () => {
		const turns = makeTurns(4);
		const onSelectTurn = vi.fn();
		render(
			<div>
				<textarea data-testid="composer-input" />
				<SessionMinimap turns={turns} activeTurnIndex={1} onSelectTurn={onSelectTurn} />
			</div>,
		);

		fireEvent.keyDown(window, { key: "ArrowUp", altKey: true });
		expect(onSelectTurn).toHaveBeenLastCalledWith(turns[0]);

		fireEvent.keyDown(window, { key: "ArrowDown", altKey: true });
		expect(onSelectTurn).toHaveBeenLastCalledWith(turns[2]);

		// Focus inside textarea must not trigger minimap navigation
		onSelectTurn.mockClear();
		const input = screen.getByTestId("composer-input");
		input.focus();
		fireEvent.keyDown(input, { key: "ArrowUp", altKey: true });
		expect(onSelectTurn).not.toHaveBeenCalled();
	});
});

describe("SessionMinimap keyboard guards", () => {
	afterEach(() => {
		cleanup();
	});

	it("ignores Alt+Arrow shortcuts when an open dialog or contenteditable element is active", () => {
		const turns = makeTurns(4);
		const onSelectTurn = vi.fn();
		const { rerender } = render(
			<div>
				<div data-testid="rich-editor" contentEditable suppressContentEditableWarning />
				<SessionMinimap turns={turns} activeTurnIndex={1} onSelectTurn={onSelectTurn} />
			</div>,
		);

		const editor = screen.getByTestId("rich-editor");
		editor.focus();
		fireEvent.keyDown(editor, { key: "ArrowDown", altKey: true });
		expect(onSelectTurn).not.toHaveBeenCalled();

		rerender(
			<div>
				<dialog open>
					<button type="button">Close</button>
				</dialog>
				<SessionMinimap turns={turns} activeTurnIndex={1} onSelectTurn={onSelectTurn} />
			</div>,
		);
		fireEvent.keyDown(window, { key: "ArrowUp", altKey: true });
		expect(onSelectTurn).not.toHaveBeenCalled();
	});
});
