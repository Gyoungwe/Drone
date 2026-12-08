// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextMenuView } from "./ContextMenu";

afterEach(() => cleanup());

describe("ContextMenuView Top Layer popover", () => {
	it("renders with popover=manual and promotes to Top Layer on mount, hides on unmount", () => {
		const openSet = new WeakSet<Element>();
		const showPopover = vi.fn(function (this: HTMLElement) {
			openSet.add(this);
		});
		const hidePopover = vi.fn(function (this: HTMLElement) {
			openSet.delete(this);
		});
		const origMatches = HTMLElement.prototype.matches;
		HTMLElement.prototype.showPopover = showPopover;
		HTMLElement.prototype.hidePopover = hidePopover;
		HTMLElement.prototype.matches = function (selector: string) {
			if (selector === ":popover-open") return openSet.has(this);
			return origMatches.call(this, selector);
		};

		try {
			const { getByTestId, unmount } = render(
				<ContextMenuView
					x={120}
					y={80}
					onClose={() => undefined}
					groups={[[{ id: "copy", label: "Copy", onSelect: () => undefined }]]}
				/>,
			);
			const menu = getByTestId("context-menu");
			expect(menu.getAttribute("popover")).toBe("manual");
			expect(showPopover).toHaveBeenCalledTimes(1);

			unmount();
			expect(hidePopover).toHaveBeenCalledTimes(1);
		} finally {
			HTMLElement.prototype.matches = origMatches;
			// @ts-expect-error cleanup test stub
			delete HTMLElement.prototype.showPopover;
			// @ts-expect-error cleanup test stub
			delete HTMLElement.prototype.hidePopover;
		}
	});
});
