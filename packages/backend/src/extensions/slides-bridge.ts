import * as fs from "node:fs";
import { resolve } from "node:path";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import type * as proto from "@gyoungwe/drone-contracts/nsh-protocol";
import { foldPath } from "@gyoungwe/drone-contracts/permissions";
import { assertNoSymlinkAncestors, isWithinDirectory } from "../nsh-host/handlers/settings-guards";
import { hasControlChars } from "../nsh-host/handlers/skills-security";
import { SlidesHistoryError } from "../nsh-host/handlers/slides-history";
import {
	createSlidesMutationService,
	type SlidesMutationService,
} from "../nsh-host/handlers/slides-mutation-service";
import { createSlidesStore } from "../nsh-host/handlers/slides-store";
import { createSlidesWatcher } from "../nsh-host/handlers/slides-watcher";
import { type NshHostContext, NshHostError } from "../nsh-host/types";
import { asNonEmptyStr, runSlidesEditAction, runSlidesInspectAction } from "./slides-bridge-actions";

export const SLIDES_COMMAND_TOPIC = "drone:slides/command/v1";

const DEFAULT_TIMEOUT_MS = 30_000;
const EXPORT_TIMEOUT_MS = 120_000;

export type SlidesBridgeResponse =
	| { readonly ok: true; readonly data: unknown }
	| {
			readonly ok: false;
			readonly code: string;
			readonly message: string;
			readonly details?: Readonly<Record<string, unknown>>;
	  };

export interface SlidesBridgeHost {
	readonly mutation: SlidesMutationService;
	readonly listDecks: () => Promise<readonly proto.SlideDeckRecord[]>;
	readonly getDeck: (deckId: string) => proto.SlideDeckRecord;
}

export interface AnswerSlidesCommandOptions {
	readonly agentDir: string;
	readonly defaultCwd?: string;
	readonly host?: SlidesBridgeHost;
	readonly timeoutMs?: number;
}

interface RawSlidesCommandPayload {
	v?: unknown;
	tool?: unknown;
	action?: unknown;
	cwd?: unknown;
	params?: unknown;
	claim?: unknown;
	reply?: unknown;
}

const activeHostsByAgentDir = new Map<string, SlidesBridgeHost>();

/** Register the live NSH host's SlidesMutationService so agent tool calls trigger `slide_deck_updated`. */
export function registerActiveSlidesBridgeHost(agentDir: string, host: SlidesBridgeHost): () => void {
	const key = resolve(agentDir);
	activeHostsByAgentDir.set(key, host);
	return () => {
		if (activeHostsByAgentDir.get(key) === host) activeHostsByAgentDir.delete(key);
	};
}

function createFallbackHost(agentDir: string, defaultCwd: string): SlidesBridgeHost {
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd,
		workspaceRoots: new Set([defaultCwd]),
		emitEvent: () => undefined,
	};
	const store = createSlidesStore(ctx);
	const watcher = createSlidesWatcher({ emitEvent: () => undefined });
	const mutation = createSlidesMutationService(ctx, {
		getDeck: (id) => store.getDeck(id),
		watcher,
	});
	return {
		mutation,
		listDecks: () => store.listDecks({ includeArchived: true }),
		getDeck: (id) => store.getDeck(id),
	};
}

async function resolveDeckId(
	host: SlidesBridgeHost,
	params: Readonly<Record<string, unknown>>,
	sessionCwd: string,
): Promise<string> {
	const explicitId = asNonEmptyStr(params.deckId);
	if (explicitId) {
		const deck = host.getDeck(explicitId);
		await assertNoSymlinkAncestors(deck.deckDir);
		return deck.id;
	}
	const rawDeckDir = asNonEmptyStr(params.deckDir);
	const allDecks = await host.listDecks();
	if (rawDeckDir) {
		if (rawDeckDir.includes("\0") || hasControlChars(rawDeckDir)) {
			throw new NshHostError("INVALID_PATH", "deckDir contains invalid characters");
		}
		const candidate = resolve(sessionCwd, rawDeckDir);
		await assertNoSymlinkAncestors(candidate);
		const st = fs.lstatSync(candidate, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) {
			throw new NshHostError("INVALID_PATH", "deckDir must be an existing non-symlink directory");
		}
		const targetFolded = foldPath(candidate);
		const matched = allDecks.find((d) => foldPath(resolve(d.deckDir)) === targetFolded);
		if (matched) return matched.id;
		if (!sessionCwd || !isWithinDirectory(candidate, resolve(sessionCwd))) {
			throw new NshHostError("INVALID_PATH", "Refused unregistered deckDir outside session workspace");
		}
		throw new NshHostError("NOT_FOUND", `No registered Slide Studio deck found at ${rawDeckDir}`);
	}
	if (sessionCwd) {
		const cwdFolded = foldPath(resolve(sessionCwd));
		const exact = allDecks.find((d) => foldPath(resolve(d.deckDir)) === cwdFolded);
		if (exact) return exact.id;
		const byWorkspace = allDecks.filter(
			(d) => !d.archived && foldPath(resolve(d.workspaceCwd)) === cwdFolded,
		);
		if (byWorkspace.length === 1 && byWorkspace[0]) return byWorkspace[0].id;
	}
	throw new NshHostError("INVALID_ARGS", "Specify deckId or deckDir to target a Slide Studio deck");
}

function toBridgeError(err: unknown): SlidesBridgeResponse {
	if (err instanceof SlidesHistoryError) {
		return {
			ok: false,
			code: err.code,
			message: err.message,
			...(err.details ? { details: err.details } : {}),
		};
	}
	if (err instanceof NshHostError) {
		return { ok: false, code: err.code, message: err.message };
	}
	return {
		ok: false,
		code: "INTERNAL_ERROR",
		message: err instanceof Error ? err.message : String(err),
	};
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, action: string): Promise<T> {
	return new Promise<T>((done, reject) => {
		const timer = setTimeout(() => {
			reject(new NshHostError("TIMEOUT", `Slide command "${action}" exceeded ${timeoutMs}ms`));
		}, timeoutMs);
		timer.unref?.();
		promise.then(
			(val) => {
				clearTimeout(timer);
				done(val);
			},
			(err: unknown) => {
				clearTimeout(timer);
				reject(err);
			},
		);
	});
}

async function executeSlidesCommand(
	options: AnswerSlidesCommandOptions,
	tool: "slide_inspect" | "slide_edit",
	action: string,
	cwd: string,
	params: Readonly<Record<string, unknown>>,
): Promise<SlidesBridgeResponse> {
	try {
		const host =
			options.host ??
			activeHostsByAgentDir.get(resolve(options.agentDir)) ??
			createFallbackHost(options.agentDir, cwd || options.defaultCwd || process.cwd());
		const deckId = await resolveDeckId(host, params, cwd || options.defaultCwd || "");
		const timeoutMs =
			options.timeoutMs ?? (action === "export_pptx" ? EXPORT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
		const task =
			tool === "slide_inspect"
				? runSlidesInspectAction(host.mutation, action, deckId, params)
				: runSlidesEditAction(host.mutation, action, deckId, params);
		const data = await withTimeout(task, timeoutMs, action);
		return { ok: true, data };
	} catch (err: unknown) {
		return toBridgeError(err);
	}
}

/**
 * Bridge `@gyoungwe/drone-harness`'s `drone:slides/command/v1` requests to Drone's `SlidesMutationService`.
 * Fails closed on invalid payloads, unauthorized actions, or out-of-scope paths.
 */
export function answerSlidesCommand(bus: EventBus, options: AnswerSlidesCommandOptions): () => void {
	return bus.on(SLIDES_COMMAND_TOPIC, (raw: unknown) => {
		if (!raw || typeof raw !== "object") return;
		const payload = raw as RawSlidesCommandPayload;
		if (
			payload.v !== 1 ||
			(payload.tool !== "slide_inspect" && payload.tool !== "slide_edit") ||
			typeof payload.action !== "string" ||
			typeof payload.claim !== "function" ||
			typeof payload.reply !== "function"
		) {
			return;
		}
		let claimed = false;
		try {
			claimed = Boolean((payload.claim as () => unknown)());
		} catch {
			return;
		}
		if (!claimed) return;
		const params =
			payload.params && typeof payload.params === "object" && !Array.isArray(payload.params)
				? (payload.params as Readonly<Record<string, unknown>>)
				: {};
		const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
		const reply = payload.reply as (res: Promise<SlidesBridgeResponse>) => void;
		try {
			reply(executeSlidesCommand(options, payload.tool, payload.action, cwd, params));
		} catch {
			// Ignore reply callback failures from closed callers.
		}
	});
}
