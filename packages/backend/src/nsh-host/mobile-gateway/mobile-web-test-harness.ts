import { buildMobileWebScript } from "./mobile-web-script";

export interface MockEl {
	tag: string;
	className: string;
	textContent: string;
	value: string;
	disabled: boolean;
	hidden: boolean;
	style: Record<string, string>;
	children: MockEl[];
	listeners: Record<string, Array<() => void>>;
	classList: { add: () => void; remove: () => void; toggle: () => void };
	append: (...nodes: MockEl[]) => void;
	removeChild: (node: MockEl) => void;
	readonly firstChild: MockEl | null;
	setAttribute: (k: string, v: string) => void;
	getAttribute: () => string | null;
	addEventListener: (ev: string, fn: () => void) => void;
	click: () => void;
}

export function makeMockEl(tag: string): MockEl {
	return {
		tag,
		className: "",
		textContent: "",
		value: "",
		disabled: false,
		hidden: false,
		style: {},
		children: [],
		listeners: {},
		classList: { add: () => undefined, remove: () => undefined, toggle: () => undefined },
		append(...nodes) {
			this.children.push(...nodes);
		},
		removeChild(node) {
			const i = this.children.indexOf(node);
			if (i >= 0) this.children.splice(i, 1);
		},
		get firstChild() {
			return this.children[0] ?? null;
		},
		setAttribute: () => undefined,
		getAttribute: () => null,
		addEventListener(ev, fn) {
			const list = this.listeners[ev] ?? [];
			list.push(fn);
			this.listeners[ev] = list;
		},
		click() {
			if (!this.disabled) for (const fn of this.listeners.click ?? []) fn();
		},
	};
}

export const walkEls = (root: MockEl): MockEl[] => [root, ...root.children.flatMap(walkEls)];

export async function bootMobileScript(rpcHandler: (method: string, args: unknown[]) => unknown) {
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
	const fetchMock = async (url: string, init?: { body?: string }) => {
		if (url === "/api/health") {
			return { ok: true, status: 200, json: async () => ({ paired: true, accessMode: "collaborate" }) };
		}
		if (url === "/api/rpc") {
			const { method, args } = JSON.parse(init?.body ?? "{}") as { method: string; args: unknown[] };
			rpcCalls.push({ method, args });
			return { ok: true, status: 200, json: async () => ({ ok: true, data: rpcHandler(method, args) }) };
		}
		return { ok: false, status: 404, json: async () => ({ ok: false }) };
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
	const doc = { getElementById: getEl, createElement: makeMockEl, querySelectorAll: () => [] };
	const win = { location: { search: "" }, history: { replaceState: () => undefined } };
	new Function("window", "document", "fetch", "EventSource", buildMobileWebScript())(
		win,
		doc,
		fetchMock,
		MockEventSource,
	);
	await new Promise((r) => setTimeout(r, 15));
	return { getEl, rpcCalls, emitSse: (payload: unknown) => onSse?.({ data: JSON.stringify(payload) }) };
}
