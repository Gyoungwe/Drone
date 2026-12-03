import { randomUUID } from "node:crypto";
import { createLogger } from "../log";
import { canonicalProjectId } from "../project-id";

const log = createLogger("host-events");

/** Host facts Drone publishes to pi-inquiry (pi-inquiry README "Host events"). */
export const HOST_EVENT_TOPICS = {
	"inquiry.compute": "pi-inquiry:host.compute",
	"inquiry.task-terminal": "pi-inquiry:host.task-terminal",
	"inquiry.local-execution": "pi-inquiry:host.local-execution",
	"inquiry.decision": "pi-inquiry:host.decision",
} as const;

export type HostEventTopic = keyof typeof HOST_EVENT_TOPICS;
type BusTopic = (typeof HOST_EVENT_TOPICS)[HostEventTopic];

export interface EventBus {
	emit(channel: string, data: unknown): void;
	on(channel: string, handler: (data: unknown) => void): () => void;
}

const MAX_REMEMBERED = 4096;

function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) deepFreeze(child);
	}
	return value;
}

/**
 * Publishes host-observed facts to the `pi.events` bus of every live session of the same project.
 * Every event gets a fresh host id; the ids are remembered so `pi-inquiry.fact` entries can be
 * audited — an id this host never published was forged by another extension on the bus.
 */
export class HostEventHub {
	private readonly buses = new Map<string, { readonly bus: EventBus; readonly projectId: string }>();
	private readonly published = new Map<string, BusTopic>();

	attach(sessionId: string, cwd: string, bus: EventBus): () => void {
		const entry = { bus, projectId: canonicalProjectId(cwd) };
		this.buses.set(sessionId, entry);
		return () => {
			if (this.buses.get(sessionId) === entry) this.buses.delete(sessionId);
		};
	}

	publish(topic: HostEventTopic, payload: unknown): void {
		const record = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : undefined;
		const projectId =
			typeof record?.projectId === "string" ? canonicalProjectId(record.projectId) : undefined;
		if (!record || !projectId) {
			log.warn("host event without project dropped", { topic });
			return;
		}
		const id = `drone:${randomUUID()}`;
		const busTopic = HOST_EVENT_TOPICS[topic];
		this.remember(id, busTopic);
		const message = deepFreeze({ v: 1, event: { ...structuredClone(record), id, projectId } });
		for (const [sessionId, target] of this.buses) {
			if (target.projectId !== projectId) continue;
			try {
				target.bus.emit(busTopic, message);
			} catch (error) {
				log.warn("host event listener failed", { topic: busTopic, sessionId, error: String(error) });
			}
		}
	}

	private remember(id: string, topic: BusTopic): void {
		this.published.set(id, topic);
		if (this.published.size <= MAX_REMEMBERED) return;
		const oldest = this.published.keys().next().value;
		if (oldest !== undefined) this.published.delete(oldest);
	}

	/** Event ids in `pi-inquiry.fact` host-event entries that this host did not publish under that topic. */
	forgedIds(entries: readonly unknown[]): string[] {
		const forged: string[] = [];
		for (const entry of entries) {
			const data =
				(entry as { customType?: string; data?: unknown }).customType === "pi-inquiry.fact"
					? (entry as { data?: { kind?: unknown; events?: unknown } }).data
					: undefined;
			if (data?.kind !== "host-events" || !Array.isArray(data.events)) continue;
			for (const event of data.events as { topic?: unknown; id?: unknown }[]) {
				if (typeof event.id !== "string") continue;
				if (this.published.get(event.id) !== event.topic) forged.push(event.id);
			}
		}
		return forged;
	}
}
