import type {
	ComputeHealthSnapshot,
	ComputeHost,
	ComputeHostInput,
	ComputeJob,
	ComputeLogChunk,
} from "@drone/shared";
import { create } from "zustand";
import { getPi } from "../api";

const EMPTY_HOSTS: ComputeHost[] = [];
const EMPTY_JOBS: ComputeJob[] = [];
const MAX_LOG_JOBS = 16;
const MAX_LOG_BYTES = 1_048_576;

const logOrder = new Set<string>();

function putJobLog(
	logsByJob: Record<string, ComputeLogChunk>,
	jobId: string,
	chunk: ComputeLogChunk,
): Record<string, ComputeLogChunk> {
	for (const key of logOrder) {
		if (!(key in logsByJob)) logOrder.delete(key);
	}
	for (const key of Object.keys(logsByJob)) {
		if (!logOrder.has(key)) logOrder.add(key);
	}
	logOrder.delete(jobId);
	logOrder.add(jobId);
	const next: Record<string, ComputeLogChunk> = {
		...logsByJob,
		[jobId]: chunk.text.length > MAX_LOG_BYTES ? { ...chunk, text: chunk.text.slice(-MAX_LOG_BYTES) } : chunk,
	};
	while (logOrder.size > MAX_LOG_JOBS) {
		const oldest = logOrder.values().next().value;
		if (oldest === undefined) break;
		logOrder.delete(oldest);
		delete next[oldest];
	}
	return next;
}

export interface ComputeState {
	hosts: ComputeHost[];
	health: ComputeHealthSnapshot | null;
	jobs: ComputeJob[];
	logsByJob: Record<string, ComputeLogChunk>;
	loading: boolean;
	error: string | null;
	initialized: boolean;
	init(): () => void;
	refresh(): Promise<void>;
	refreshJobs(): Promise<void>;
	saveHost(input: ComputeHostInput): Promise<ComputeHost>;
	removeHost(id: string): Promise<void>;
	probeHost(id: string): Promise<ComputeHost>;
	cancelJob(id: string): Promise<void>;
	loadLogs(id: string, cursor?: string): Promise<ComputeLogChunk>;
}

const subscriptionState: { refCount: number; unsubscribers: Array<() => void> } = {
	refCount: 0,
	unsubscribers: [],
};

export const useComputeStore = create<ComputeState>((set, get) => ({
	hosts: EMPTY_HOSTS,
	health: null,
	jobs: EMPTY_JOBS,
	logsByJob: {},
	loading: false,
	error: null,
	initialized: false,

	init: () => {
		if (subscriptionState.refCount === 0) {
			const pi = getPi();
			const next: Array<() => void> = [];
			try {
				next.push(
					pi.onHealthChanged((health) =>
						set((state) => ({
							health,
							hosts: state.hosts.map((host) => {
								const update = health.hosts.find((item) => item.id === host.id);
								return update ? { ...host, health: { ...host.health, ...update } } : host;
							}),
						})),
					),
				);
				next.push(
					pi.onJobUpdated((job) =>
						set((state) => ({
							jobs: state.jobs.some((item) => item.id === job.id)
								? state.jobs.map((item) => (item.id === job.id ? job : item))
								: [job, ...state.jobs].slice(0, 100),
						})),
					),
				);
				next.push(
					pi.onLogChunk((chunk) =>
						set((state) => {
							const previous = state.logsByJob[chunk.jobId];
							const text =
								previous && previous.cursor !== chunk.cursor ? `${previous.text}${chunk.text}` : chunk.text;
							return { logsByJob: putJobLog(state.logsByJob, chunk.jobId, { ...chunk, text }) };
						}),
					),
				);
			} catch (error) {
				for (const unsubscribe of next) unsubscribe();
				throw error;
			}
			subscriptionState.unsubscribers = next;
			set({ initialized: true });
		}
		subscriptionState.refCount += 1;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			subscriptionState.refCount = Math.max(0, subscriptionState.refCount - 1);
			if (subscriptionState.refCount === 0) {
				for (const unsubscribe of subscriptionState.unsubscribers) unsubscribe();
				subscriptionState.unsubscribers = [];
				set({ initialized: false });
			}
		};
	},

	refresh: async () => {
		if (get().loading) return;
		set({ loading: true, error: null });
		try {
			const [hosts, health] = await Promise.all([getPi().listHosts(), getPi().getHealthSnapshot()]);
			set({ hosts, health, loading: false, error: null });
		} catch (error) {
			set({ loading: false, error: error instanceof Error ? error.message : String(error) });
		}
	},
	refreshJobs: async () => {
		try {
			const jobs = await getPi().listJobs();
			set({ jobs, error: null });
		} catch (error) {
			set({ error: error instanceof Error ? error.message : String(error) });
		}
	},
	saveHost: async (input) => {
		const host = await getPi().saveHost(input);
		set((state) => ({
			hosts: [...state.hosts.filter((item) => item.id !== host.id && item.alias !== host.alias), host],
		}));
		return host;
	},
	removeHost: async (id) => {
		await getPi().removeHost(id);
		set((state) => ({ hosts: state.hosts.filter((host) => host.id !== id) }));
	},
	probeHost: async (id) => {
		const host = await getPi().probeHost(id);
		set((state) => ({ hosts: state.hosts.map((item) => (item.id === host.id ? host : item)) }));
		return host;
	},
	cancelJob: async (id) => {
		await getPi().cancelJob(id);
		set((state) => ({
			jobs: state.jobs.map((job) => (job.id === id ? { ...job, state: "cancelled" } : job)),
		}));
	},
	loadLogs: async (id, cursor) => {
		const chunk = await getPi().getLogs(id, cursor);
		set((state) => ({ logsByJob: putJobLog(state.logsByJob, id, chunk) }));
		return chunk;
	},
}));

export function selectHosts(state: ComputeState): ComputeHost[] {
	return state.hosts.length ? state.hosts : EMPTY_HOSTS;
}

export function selectJobs(state: ComputeState): ComputeJob[] {
	return state.jobs.length ? state.jobs : EMPTY_JOBS;
}
