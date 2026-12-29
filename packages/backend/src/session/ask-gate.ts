import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { AskRequest, AskResolved, AskResponse } from "@drone/shared";

export type AskRequestSender = (request: AskRequest) => boolean;

export interface AskQuestionRoute {
	readonly ownerId: number;
	send(request: AskRequest): boolean;
	resolved(result: AskResolved): void;
}
export class AskGate {
	private readonly routes = new AsyncLocalStorage<AskQuestionRoute>();
	withRoute<T>(route: AskQuestionRoute, execute: () => Promise<T>): Promise<T> {
		return this.routes.run(route, execute);
	}

	private sessionId = "";
	private readonly pending = new Map<
		string,
		{ request: AskRequest; settle: (response: AskResponse) => void; cleanup: () => void; ownerId?: number }
	>();

	constructor(
		private readonly send: AskRequestSender,
		private readonly onResolved?: (result: AskResolved) => void,
	) {}

	bindSession(sessionId: string): void {
		this.sessionId = sessionId;
	}

	boundSessionId(): string {
		return this.sessionId;
	}

	pendingCount(): number {
		return this.pending.size;
	}

	ask(input: Omit<AskRequest, "id" | "sessionId">, signal?: AbortSignal): Promise<AskResponse> {
		if (!this.sessionId) throw new Error("Ask UI is not bound to a session");
		const id = randomUUID();
		const route = this.routes.getStore();
		return new Promise<AskResponse>((resolve) => {
			let settled = false;
			const settle = (response: AskResponse) => {
				if (settled) return;
				settled = true;
				resolve(response);
				const result: AskResolved = { sessionId: this.sessionId, requestId: id };
				route?.resolved(result);
				this.onResolved?.(result);
			};
			const finish = (response: AskResponse) => {
				const item = this.pending.get(id);
				if (!item) return;
				this.pending.delete(id);
				item.cleanup();
				settle(response);
			};
			const onAbort = () => finish({ kind: "cancel" });
			const cleanup = () => signal?.removeEventListener("abort", onAbort);
			const request: AskRequest = { id, sessionId: this.sessionId, ...input };
			this.pending.set(id, { request, settle, cleanup, ownerId: route?.ownerId });
			if (signal?.aborted) return finish({ kind: "cancel" });
			signal?.addEventListener("abort", onAbort, { once: true });
			if (!(route ? route.send(request) : this.send(request))) finish({ kind: "cancel" });
		});
	}

	respond(requestId: string, response: AskResponse, ownerId?: number): boolean {
		const pending = this.pending.get(requestId);
		if (!pending || (pending.ownerId !== undefined && pending.ownerId !== ownerId)) return false;
		// Remove synchronously so immediate listPending() or duplicate respond() sees it resolved,
		// while deferring promise resolution so the IPC reply returns before the agent continues.
		this.pending.delete(requestId);
		pending.cleanup();
		setImmediate(() => pending.settle(response));
		return true;
	}

	listPending(ownerId?: number): AskRequest[] {
		const out: AskRequest[] = [];
		for (const item of this.pending.values()) {
			if (item.ownerId !== undefined && item.ownerId !== ownerId) continue;
			out.push(item.request);
		}
		return out;
	}

	/** Cancel all pending ask requests immediately (e.g. on session abort) and notify listeners. */
	cancelAll(): number {
		const items = [...this.pending.values()];
		if (items.length === 0) return 0;
		this.pending.clear();
		for (const pending of items) {
			pending.cleanup();
			pending.settle({ kind: "cancel" });
		}
		return items.length;
	}

	dispose(): void {
		this.cancelAll();
	}
}
