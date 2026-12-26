import * as fs from "node:fs";
import { resolve } from "node:path";
import type { PermissionMode } from "@drone/shared";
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
import type { ChildPermissionContext } from "../tools/subagent/child-permission-context";
import { getChildEventCaller } from "./child-event-bus";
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
	readonly expectedSessionId?: () => string | undefined;
	readonly isReadOnlySession?: (sessionId: string | undefined) => boolean;
	readonly mode?: (sessionId: string | undefined) => PermissionMode | "plan" | "readOnly";
	readonly childContext?: (sessionId: string | undefined) => ChildPermissionContext | undefined;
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

function isDeckWithinTrustedCwd(deck: proto.SlideDeckRecord, trustedCwd: string): boolean {
	if (!trustedCwd.trim()) return false;
	const root = resolve(trustedCwd);
	const deckDir = resolve(deck.deckDir);
	const wsDir = resolve(deck.workspaceCwd);
	const rootFold = foldPath(root);
	if (foldPath(deckDir) === rootFold || isWithinDirectory(deckDir, root)) return true;
	if (deck.bindingMode === "standalone") {
		return isWithinDirectory(root, deckDir);
	}
	return foldPath(wsDir) === rootFold || isWithinDirectory(wsDir, root);
}

function assertDeckAuthorized(deck: proto.SlideDeckRecord, trustedCwd: string): void {
	if (!isDeckWithinTrustedCwd(deck, trustedCwd)) {
		throw new NshHostError("FORBIDDEN_PATH", "Slide deck is outside the current session workspace");
	}
}

async function resolveDeckId(
	host: SlidesBridgeHost,
	params: Readonly<Record<string, unknown>>,
	trustedCwd: string,
): Promise<string> {
	if (!trustedCwd.trim()) {
		throw new NshHostError("FORBIDDEN_PATH", "Trusted session workspace is required");
	}
	const explicitId = asNonEmptyStr(params.deckId);
	if (explicitId) {
		const deck = host.getDeck(explicitId);
		assertDeckAuthorized(deck, trustedCwd);
		await assertNoSymlinkAncestors(deck.deckDir);
		return deck.id;
	}
	const rawDeckDir = asNonEmptyStr(params.deckDir);
	const allDecks = await host.listDecks();
	if (rawDeckDir) {
		if (rawDeckDir.includes("\0") || hasControlChars(rawDeckDir)) {
			throw new NshHostError("INVALID_PATH", "deckDir contains invalid characters");
		}
		const candidate = resolve(trustedCwd, rawDeckDir);
		await assertNoSymlinkAncestors(candidate);
		const st = fs.lstatSync(candidate, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) {
			throw new NshHostError("INVALID_PATH", "deckDir must be an existing non-symlink directory");
		}
		const targetFolded = foldPath(candidate);
		const matched = allDecks.find((d) => foldPath(resolve(d.deckDir)) === targetFolded);
		if (matched) {
			assertDeckAuthorized(matched, trustedCwd);
			return matched.id;
		}
		if (!isWithinDirectory(candidate, resolve(trustedCwd))) {
			throw new NshHostError("INVALID_PATH", "Refused unregistered deckDir outside session workspace");
		}
		throw new NshHostError("NOT_FOUND", `No registered Slide Studio deck found at ${rawDeckDir}`);
	}
	const cwdFolded = foldPath(resolve(trustedCwd));
	const exact = allDecks.find((d) => foldPath(resolve(d.deckDir)) === cwdFolded);
	if (exact) return exact.id;
	const byWorkspace = allDecks.filter((d) => !d.archived && foldPath(resolve(d.workspaceCwd)) === cwdFolded);
	if (byWorkspace.length === 1 && byWorkspace[0]) return byWorkspace[0].id;
	throw new NshHostError("INVALID_ARGS", "Specify deckId or deckDir to target a Slide Studio deck");
}

function assertWritePermission(
	options: AnswerSlidesCommandOptions,
	callerSessionId: string | undefined,
): void {
	const sessionId = callerSessionId ?? options.expectedSessionId?.();
	if (options.isReadOnlySession?.(sessionId)) {
		throw new NshHostError("READ_ONLY_SESSION", "slide_edit is forbidden in a read-only session");
	}
	const child = callerSessionId ? options.childContext?.(callerSessionId) : undefined;
	if (child?.botName.toLowerCase() === "review") {
		throw new NshHostError("READ_ONLY_SESSION", "slide_edit is forbidden for the read-only review bot");
	}
	const mode = options.mode?.(sessionId);
	if (mode === "plan" || mode === "readOnly") {
		throw new NshHostError("READ_ONLY_MODE", "slide_edit is forbidden in plan/read-only mode");
	}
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
	callerSessionId: string | undefined,
	params: Readonly<Record<string, unknown>>,
): Promise<SlidesBridgeResponse> {
	try {
		if (tool === "slide_edit") assertWritePermission(options, callerSessionId);
		const trustedCwd = options.defaultCwd?.trim() ?? "";
		const host =
			options.host ??
			activeHostsByAgentDir.get(resolve(options.agentDir)) ??
			createFallbackHost(options.agentDir, trustedCwd || process.cwd());
		const deckId = await resolveDeckId(host, params, trustedCwd);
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
 * Always scopes deck access to the host-trusted `options.defaultCwd` and enforces read-only session/mode boundaries.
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
		const callerSessionId = getChildEventCaller(raw);
		const params =
			payload.params && typeof payload.params === "object" && !Array.isArray(payload.params)
				? (payload.params as Readonly<Record<string, unknown>>)
				: {};
		const reply = payload.reply as (res: Promise<SlidesBridgeResponse>) => void;
		try {
			reply(executeSlidesCommand(options, payload.tool, payload.action, callerSessionId, params));
		} catch {
			// Ignore reply callback failures from closed callers.
		}
	});
}
