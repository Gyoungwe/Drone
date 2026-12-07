// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifySafeHref, isDangerousHref, SafeMarkdownBody } from "./SafeMarkdownBody";

vi.mock("markstream-react", () => ({
	default: ({ content }: { content: string }) => {
		const match = /\[([^\]]+)\]\(([^)]+)\)/.exec(content);
		if (match) {
			return (
				<div data-testid="mock-md">
					<a href={match[2]}>{match[1]}</a>
				</div>
			);
		}
		return <div data-testid="mock-md">{content}</div>;
	},
}));

describe("SafeMarkdownBody href classifier", () => {
	it("identifies dangerous protocols including whitespace, case, and control/encoded variants", () => {
		const dangerous = [
			"javascript:alert(1)",
			"JAVASCRIPT:alert(1)",
			"  JaVaScRiPt:alert(1)",
			"java\tscript:alert(1)",
			"java\nscript:alert(1)",
			"\u0001javascript:alert(1)",
			"java%0ascript:alert(1)",
			"%6aavascript:alert(1)",
			"%256aavascript:alert(1)",
			"%256aavascript%253aalert(1)",
			"java%2509script:alert(1)",
			"javascript%3a%ZZalert(1)",
			"data:text/html,<script>alert(1)</script>",
			"DATA:text/html;base64,PHNjcmlwdD4=",
			"vbscript:msgbox(1)",
			"  VbScRiPt:msgbox(1)",
			"file:///etc/passwd",
			"FILE:///C:/Windows/win.ini",
		];
		for (const href of dangerous) {
			expect(isDangerousHref(href), href).toBe(true);
			expect(classifySafeHref(href), href).toEqual({ kind: "blocked" });
		}
	});

	it("blocks protocol-relative URLs, encoded/unlisted schemes, and control-char or malformed http links", () => {
		const blocked = [
			"//evil.com/phish",
			"///etc/passwd",
			"\\\\evil.com\\share",
			"/\\evil.com",
			"/%2fevil.com",
			"%2f%2fevil.com",
			"mailto:victim@example.com",
			"mailto%3avictim@example.com",
			"custom-unlisted://foo",
			"custom-unlisted%3a//foo",
			"http\t://evil.com",
			"https://evil.com/\u0000x",
			"http ://evil.com",
			"https://",
			"drone-wiki ://TOX",
		];
		for (const href of blocked) {
			expect(classifySafeHref(href, ["drone-wiki://"]), href).toEqual({ kind: "blocked" });
		}
	});

	it("allows https, http, anchor, relative, and explicitly allowlisted custom schemes", () => {
		expect(classifySafeHref("https://example.com/paper")).toEqual({
			kind: "external",
			href: "https://example.com/paper",
		});
		expect(classifySafeHref("http://localhost:8080/doc")).toEqual({
			kind: "external",
			href: "http://localhost:8080/doc",
		});
		expect(classifySafeHref("#section-2")).toEqual({ kind: "anchor", href: "#section-2" });
		expect(classifySafeHref("papers/cell-2026.pdf")).toEqual({
			kind: "relative",
			href: "papers/cell-2026.pdf",
		});
		expect(classifySafeHref("drone-wiki://TOX", ["drone-wiki://"])).toEqual({
			kind: "custom",
			href: "drone-wiki://TOX",
		});
		expect(classifySafeHref("custom-unlisted://foo")).toEqual({ kind: "blocked" });
	});
});

describe("SafeMarkdownBody click interception", () => {
	const openExternal = vi.fn(async () => undefined);

	beforeEach(() => {
		openExternal.mockClear();
		(window as unknown as { pi?: unknown }).pi = { openExternal };
	});

	afterEach(() => {
		cleanup();
		delete (window as unknown as { pi?: unknown }).pi;
	});

	it("blocks dangerous links on click and never calls openExternal or onRelativeLink", () => {
		const onRelativeLink = vi.fn();
		const blockedCases = [
			"[xss](javascript:alert(1))",
			"[xss](  JaVaScRiPt:alert(1))",
			"[xss](java\tscript:alert(1))",
			"[data](data:text/html,<script>1</script>)",
			"[vbs](vbscript:msgbox(1))",
			"[file](file:///etc/passwd)",
		];
		for (const md of blockedCases) {
			const { container, unmount } = render(
				<SafeMarkdownBody content={md} onRelativeLink={onRelativeLink} />,
			);
			const link = container.querySelector("a");
			expect(link).not.toBeNull();
			const event = new MouseEvent("click", { bubbles: true, cancelable: true });
			link?.dispatchEvent(event);
			expect(event.defaultPrevented, md).toBe(true);
			const auxEvent = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
			link?.dispatchEvent(auxEvent);
			expect(auxEvent.defaultPrevented, `${md} auxclick`).toBe(true);
			unmount();
		}
		expect(openExternal).not.toHaveBeenCalled();
		expect(onRelativeLink).not.toHaveBeenCalled();
	});

	it("routes https links to openExternal and lets anchor links pass through", () => {
		const { container: extContainer } = render(
			<SafeMarkdownBody content="[Nature](https://www.nature.com/articles/s41586)" />,
		);
		const extLink = extContainer.querySelector("a");
		expect(extLink).not.toBeNull();
		if (extLink) fireEvent.click(extLink);
		expect(openExternal).toHaveBeenCalledTimes(1);
		expect(openExternal).toHaveBeenCalledWith("https://www.nature.com/articles/s41586");

		openExternal.mockClear();
		const { container: anchorContainer } = render(<SafeMarkdownBody content="[Methods](#methods)" />);
		const anchorLink = anchorContainer.querySelector("a");
		expect(anchorLink).not.toBeNull();
		const anchorEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
		anchorLink?.dispatchEvent(anchorEvent);
		expect(anchorEvent.defaultPrevented).toBe(false);
		expect(openExternal).not.toHaveBeenCalled();
	});
});
