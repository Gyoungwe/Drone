import MarkdownRender from "markstream-react";
import { type MouseEvent, type Ref, useCallback } from "react";
import { getPi } from "../../api";

const DANGEROUS_PROTOCOL_RE = /^(?:javascript|data|vbscript|file):/i;
const ANY_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const PROTOCOL_RELATIVE_RE = /^[/\\]{2}/;
const MAX_DECODE_ROUNDS = 4;

function hasControlChar(raw: string): boolean {
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
	}
	return false;
}

function stripControlAndSpace(raw: string): string {
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
		out += raw[i];
	}
	return out;
}

function decodeOnce(raw: string): string {
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw.replaceAll(/%([0-9a-fA-F]{2})/g, (_m, hex: string) =>
			String.fromCharCode(Number.parseInt(hex, 16)),
		);
	}
}

function decodeIteratively(raw: string): string {
	let current = raw;
	for (let round = 0; round < MAX_DECODE_ROUNDS; round++) {
		const next = decodeOnce(current);
		if (next === current) break;
		current = next;
	}
	return current;
}

function isValidHttpUrl(href: string): boolean {
	try {
		const parsed = new URL(href);
		return parsed.protocol === "http:" || parsed.protocol === "https:";
	} catch {
		return false;
	}
}

export function isDangerousHref(rawHref: string): boolean {
	const compact = stripControlAndSpace(rawHref);
	if (DANGEROUS_PROTOCOL_RE.test(compact)) return true;
	const decodedCompact = stripControlAndSpace(decodeIteratively(rawHref));
	return DANGEROUS_PROTOCOL_RE.test(decodedCompact);
}

export type SafeHrefAction =
	| { kind: "blocked" }
	| { kind: "custom"; href: string }
	| { kind: "external"; href: string }
	| { kind: "anchor"; href: string }
	| { kind: "relative"; href: string };

export function classifySafeHref(rawHref: string, allowedSchemes?: readonly string[]): SafeHrefAction {
	const trimmed = rawHref.trim();
	if (!trimmed || hasControlChar(trimmed) || isDangerousHref(trimmed)) return { kind: "blocked" };
	const compact = stripControlAndSpace(trimmed);
	const decodedCompact = stripControlAndSpace(decodeIteratively(trimmed));
	if (PROTOCOL_RELATIVE_RE.test(compact) || PROTOCOL_RELATIVE_RE.test(decodedCompact)) {
		return { kind: "blocked" };
	}
	if (allowedSchemes) {
		const lowerTrimmed = trimmed.toLowerCase();
		for (const scheme of allowedSchemes) {
			if (lowerTrimmed.startsWith(scheme.toLowerCase())) {
				return { kind: "custom", href: trimmed };
			}
		}
	}
	if (/^https?:\/\//i.test(compact)) {
		return isValidHttpUrl(trimmed) ? { kind: "external", href: trimmed } : { kind: "blocked" };
	}
	if (trimmed.startsWith("#")) return { kind: "anchor", href: trimmed };
	if (ANY_SCHEME_RE.test(compact) || ANY_SCHEME_RE.test(decodedCompact)) return { kind: "blocked" };
	return { kind: "relative", href: trimmed };
}

export interface SafeMarkdownBodyProps {
	content: string;
	className?: string;
	bodyRef?: Ref<HTMLDivElement>;
	allowedSchemes?: readonly string[];
	onCustomLink?: (href: string) => void;
	onRelativeLink?: (href: string) => void;
	onExternalLink?: (href: string) => void;
	final?: boolean;
	fade?: boolean;
	deferNodesUntilVisible?: boolean;
}

export function SafeMarkdownBody({
	content,
	className = "v2-kn-md-body markdown-body select-text",
	bodyRef,
	allowedSchemes,
	onCustomLink,
	onRelativeLink,
	onExternalLink,
	final = true,
	fade = false,
	deferNodesUntilVisible = false,
}: SafeMarkdownBodyProps) {
	const handleClick = useCallback(
		(event: MouseEvent<HTMLDivElement>) => {
			const target = event.target instanceof Element ? event.target.closest("a[href]") : null;
			if (!(target instanceof HTMLAnchorElement)) return;
			const href = target.getAttribute("href");
			if (!href) return;
			const action = classifySafeHref(href, allowedSchemes);
			if (action.kind === "anchor") return;
			event.preventDefault();
			event.stopPropagation();
			if (action.kind === "blocked") return;
			if (action.kind === "custom") {
				onCustomLink?.(action.href);
				return;
			}
			if (action.kind === "external") {
				if (onExternalLink) onExternalLink(action.href);
				else void getPi().openExternal(action.href);
				return;
			}
			onRelativeLink?.(action.href);
		},
		[allowedSchemes, onCustomLink, onExternalLink, onRelativeLink],
	);

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: delegated link click guard for rendered markdown anchors
		// biome-ignore lint/a11y/useKeyWithClickEvents: native anchor elements handle keyboard activation and bubble click
		<div ref={bodyRef} className={className} onClick={handleClick} onAuxClick={handleClick}>
			<MarkdownRender
				content={content}
				final={final}
				fade={fade}
				deferNodesUntilVisible={deferNodesUntilVisible}
			/>
		</div>
	);
}
