import {
	buildMobileWebScript,
	type MobileWebBuildOptions,
} from "../../src/nsh-host/mobile-gateway/mobile-web-script";

export interface MockEl {
	tag: string;
	className: string;
	textContent: string;
	value: string;
	disabled: boolean;
	hidden: boolean;
	style: Record<string, string>;
	children: MockEl[];
	attrs: Record<string, string>;
	listeners: Record<string, Array<() => void>>;
	classList: { add: (c: string) => void; remove: (c: string) => void; toggle: (c: string) => boolean };
	append: (...nodes: MockEl[]) => void;
	removeChild: (node: MockEl) => void;
	readonly firstChild: MockEl | null;
	setAttribute: (k: string, v: string) => void;
	getAttribute: (k: string) => string | null;
	addEventListener: (ev: string, fn: () => void) => void;
	click: () => void;
}

export function makeMockEl(tag: string): MockEl {
	const classes = new Set<string>();
	const node: MockEl = {
		tag,
		className: "",
		textContent: "",
		value: "",
		disabled: false,
		hidden: false,
		style: {},
		children: [],
		attrs: {},
		listeners: {},
		classList: {
			add: (c: string) => {
				classes.add(c);
			},
			remove: (c: string) => {
				classes.delete(c);
			},
			toggle: (c: string) => {
				if (classes.has(c)) {
					classes.delete(c);
					return false;
				}
				classes.add(c);
				return true;
			},
		},
		append(...nodes) {
			this.children.push(...nodes);
		},
		removeChild(child) {
			const i = this.children.indexOf(child);
			if (i >= 0) this.children.splice(i, 1);
		},
		get firstChild() {
			return this.children[0] ?? null;
		},
		setAttribute(k, v) {
			this.attrs[k] = String(v);
		},
		getAttribute(k) {
			return this.attrs[k] ?? null;
		},
		addEventListener(ev, fn) {
			const list = this.listeners[ev] ?? [];
			list.push(fn);
			this.listeners[ev] = list;
		},
		click() {
			if (!this.disabled) for (const fn of this.listeners.click ?? []) fn();
		},
	};
	return node;
}

export const walkEls = (root: MockEl): MockEl[] => [root, ...root.children.flatMap(walkEls)];

export async function bootMobileScript(
	rpcHandler: (method: string, args: unknown[]) => unknown,
	assetTextMap?: Record<string, string>,
	options: MobileWebBuildOptions & { search?: string } = {},
) {
	const byId = new Map<string, MockEl>();
	const getEl = (id: string) => {
		let node = byId.get(id);
		if (!node) {
			node = makeMockEl("div");
			byId.set(id, node);
		}
		return node;
	};
	const rpcCalls: Array<{ method: string; args: unknown[] }> = [];
	const fetchedUrls: string[] = [];
	const fetchMock = async (url: string, init?: { body?: string }) => {
		fetchedUrls.push(url);
		if (url === "/api/health") {
			return { ok: true, status: 200, json: async () => ({ paired: true, accessMode: "collaborate" }) };
		}
		if (url === "/api/rpc") {
			const { method, args } = JSON.parse(init?.body ?? "{}") as { method: string; args: unknown[] };
			rpcCalls.push({ method, args });
			return { ok: true, status: 200, json: async () => ({ ok: true, data: rpcHandler(method, args) }) };
		}
		if (assetTextMap && url in assetTextMap) {
			const text = assetTextMap[url] ?? "";
			return { ok: true, status: 200, text: async () => text, json: async () => ({}) };
		}
		return { ok: false, status: 404, text: async () => "", json: async () => ({ ok: false }) };
	};
	let onSse: ((ev: { data: string }) => void) | null = null;
	class MockEventSource {
		set onmessage(fn: (ev: { data: string }) => void) {
			onSse = fn;
		}
		close() {
			onSse = null;
		}
	}
	const doc = {
		getElementById: getEl,
		createElement: makeMockEl,
		createTextNode: (text: string) => {
			const t = makeMockEl("#text");
			t.textContent = String(text);
			return t;
		},
		querySelectorAll: () => [],
		addEventListener: () => undefined,
		hidden: false,
		head: makeMockEl("head"),
		body: makeMockEl("body"),
	};
	const search = options.search ?? "";
	const win = {
		location: { search, href: `http://127.0.0.1/${search}` },
		history: { replaceState: () => undefined },
	};
	new Function("window", "document", "fetch", "EventSource", buildMobileWebScript(options))(
		win,
		doc,
		fetchMock,
		MockEventSource,
	);
	await new Promise((r) => setTimeout(r, 15));
	return {
		getEl,
		rpcCalls,
		fetchedUrls,
		emitSse: (payload: unknown) => onSse?.({ data: JSON.stringify(payload) }),
	};
}
