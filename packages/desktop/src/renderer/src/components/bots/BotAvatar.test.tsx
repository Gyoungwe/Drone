// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotAvatar, resolveBotAvatar } from "./BotAvatar";
import { BOT_AVATAR_KINDS } from "./insect-art";

vi.stubGlobal("React", React);
afterEach(cleanup);

function ids(container: HTMLElement): string[] {
	return [...container.querySelectorAll("[id]")].map((node) => node.id);
}

describe("bot avatars", () => {
	it("never repeat an id when all five render on one page, or one renders twice", () => {
		const { container } = render(
			<>
				{BOT_AVATAR_KINDS.map((kind) => (
					<BotAvatar key={kind} kind={kind} />
				))}
				<BotAvatar kind="mantis" size={54} ring="failed" source="user" />
				<BotAvatar kind="bee" size={168} />
			</>,
		);
		const all = ids(container);
		expect(all.length).toBe(2 * 7 - 1);
		expect(new Set(all).size).toBe(all.length);
		for (const href of [...container.querySelectorAll("[filter],[clip-path]")].map(
			(node) => node.getAttribute("filter") ?? node.getAttribute("clip-path"),
		))
			expect(all).toContain(/^url\(#(.+)\)$/u.exec(href ?? "")?.[1]);
	});

	it("is decorative: hidden from assistive tech, the name comes from text next to it", () => {
		const { getAllByTestId } = render(<BotAvatar kind="beetle" ring="waiting" source="builtin" />);
		const avatar = getAllByTestId("bot-avatar")[0] as HTMLElement;
		expect(avatar.getAttribute("aria-hidden")).toBe("true");
		expect(avatar.dataset.ring).toBe("waiting");
		expect(avatar.textContent).toBe("D");
	});

	it("draws the light backdrop through a theme variable (dark theme gets a dark one)", () => {
		const { container } = render(<BotAvatar kind="ant" />);
		const backdrop = container.querySelector(".bot-av-bg") as SVGElement;
		expect(backdrop.style.getPropertyValue("--bot-bg-dark")).toBeTruthy();
		const css = readFileSync(join(__dirname, "../../styles/bots.css"), "utf8");
		expect(css).toMatch(/\[data-theme="dark"\] \.bot-av-bg \{\s*fill: var\(--bot-bg-dark\);/u);
	});

	it("stops the ring animation under reduced motion", () => {
		const css = readFileSync(join(__dirname, "../../styles/bots.css"), "utf8");
		expect(css).toMatch(
			/@media \(prefers-reduced-motion: reduce\) \{\s*\.bot-av,\s*\.bot-av\[data-ring\] \{\s*animation: none;/u,
		);
	});

	it("falls back to one of the five for missing or unknown avatars, stably by name", () => {
		expect(resolveBotAvatar("beetle", "x")).toBe("beetle");
		expect(resolveBotAvatar("robot", "scout")).toBe(resolveBotAvatar(undefined, "scout"));
		expect(BOT_AVATAR_KINDS).toContain(resolveBotAvatar(undefined, "scout"));
	});
});
