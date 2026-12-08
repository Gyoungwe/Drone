/** 探测元素是否已在 Top Layer 打开（兼容未实现 :popover-open 伪类的 jsdom） */
export function isPopoverOpen(el: HTMLElement): boolean {
	try {
		return el.matches(":popover-open");
	} catch (error) {
		if (error instanceof DOMException || error instanceof SyntaxError) return false;
		throw error;
	}
}

/** 将 popover="manual" 元素推入浏览器 Top Layer；reopen=true 时先关再开以重新置顶到最新 dialog 之上 */
export function showManualPopover(el: HTMLElement | null, reopen = false): void {
	if (!el || typeof el.showPopover !== "function") return;
	try {
		const opened = isPopoverOpen(el);
		if (opened && !reopen) return;
		if (opened && reopen && typeof el.hidePopover === "function") el.hidePopover();
		el.showPopover();
	} catch (error) {
		if (error instanceof DOMException && error.name === "InvalidStateError") return;
		console.warn("[top-layer] showPopover failed", error);
	}
}

/** 从 Top Layer 隐藏 popover="manual" 元素 */
export function hideManualPopover(el: HTMLElement | null): void {
	if (!el || typeof el.hidePopover !== "function") return;
	try {
		if (isPopoverOpen(el)) el.hidePopover();
	} catch (error) {
		if (error instanceof DOMException && error.name === "InvalidStateError") return;
		console.warn("[top-layer] hidePopover failed", error);
	}
}
