import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	SLIDE_EDIT_TOOL,
	SLIDE_INSPECT_TOOL,
	SLIDES_COMMAND_TOPIC,
	SLIDES_DOMAIN_NAMESPACE,
	type SlideEditParams,
	type SlideInspectParams,
	slideEditParams,
	slideInspectParams,
} from "./params.ts";

export {
	SLIDE_EDIT_TOOL,
	SLIDE_INSPECT_TOOL,
	SLIDES_COMMAND_TOPIC,
	SLIDES_DOMAIN_NAMESPACE,
	SLIDES_TOOLS,
	type SlideEditParams,
	type SlideInspectParams,
	slideEditParams,
	slideInspectParams,
} from "./params.ts";

export type SlidesCommandResponse =
	| { readonly ok: true; readonly data: unknown }
	| {
			readonly ok: false;
			readonly code: string;
			readonly message: string;
			readonly details?: Readonly<Record<string, unknown>>;
	  };

export interface SlidesCommandRequest {
	readonly v: 1;
	readonly tool: typeof SLIDE_INSPECT_TOOL | typeof SLIDE_EDIT_TOOL;
	readonly action: string;
	readonly cwd: string;
	readonly params: Readonly<Record<string, unknown>>;
	readonly signal?: AbortSignal;
	claim(): boolean;
	reply(result: SlidesCommandResponse | Promise<SlidesCommandResponse>): void;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const EXPORT_TIMEOUT_MS = 120_000;
const WRITE_ACTIONS = new Set(["patch_elements", "update_notes", "manage_slides", "checkpoint", "rollback"]);

function errorGuidance(code: string, details?: Readonly<Record<string, unknown>>): string | undefined {
	if (code === "REVISION_CONFLICT") {
		const head = typeof details?.currentHeadRev === "string" ? details.currentHeadRev : "latest";
		return `The deck changed since your last read (current headRevId=${head}). Call slide_inspect (deck_status or inspect_slide) to read the latest revision and user edits before retrying slide_edit with the updated expectedHeadRev.`;
	}
	if (code === "USER_EDIT_PROTECTED") {
		const rev = typeof details?.lastUserRevId === "string" ? details.lastUserRevId : "<lastUserRevId>";
		return `This slide or element has recent manual edits by the user (lastUserRevId=${rev}). Respect the user's changes: call slide_inspect first, prefer editing other untouched elements, or only pass acknowledgeUserEditRev="${rev}" if the user explicitly asked to refine those edits.`;
	}
	if (code === "SLIDE_LOCKED_BY_USER") {
		return "This slide is locked by the user (lockedByUser=true). Do not overwrite or delete it; inform the user or edit only unlocked slides.";
	}
	if (code === "BRIDGE_UNAVAILABLE") {
		return "Slide Studio host bridge is unavailable in this session.";
	}
	return undefined;
}

function formatErrorResult(code: string, message: string, details?: Readonly<Record<string, unknown>>) {
	const guidance = errorGuidance(code, details);
	const payload = {
		ok: false as const,
		code,
		message,
		...(guidance ? { guidance } : {}),
		...(details ? { details } : {}),
	};
	return {
		content: [{ type: "text" as const, text: JSON.stringify(payload) }],
		details: payload,
	};
}

function formatSuccessResult(data: unknown) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(data) }],
		details: data,
	};
}

/** Dispatch a structured command over `drone:slides/command/v1` with claim check, abort, and timeout. */
export function dispatchSlidesCommand(
	pi: Pick<ExtensionAPI, "events">,
	req: Omit<SlidesCommandRequest, "v" | "claim" | "reply">,
	timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<SlidesCommandResponse> {
	if (req.signal?.aborted) {
		return Promise.resolve({ ok: false, code: "ABORTED", message: "Slide command was aborted." });
	}
	return new Promise<SlidesCommandResponse>((resolve) => {
		let claimed = false;
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (response: SlidesCommandResponse) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			req.signal?.removeEventListener("abort", onAbort);
			resolve(response);
		};
		const onAbort = () => finish({ ok: false, code: "ABORTED", message: "Slide command was aborted." });
		req.signal?.addEventListener("abort", onAbort, { once: true });

		const payload: SlidesCommandRequest = {
			v: 1,
			tool: req.tool,
			action: req.action,
			cwd: req.cwd,
			params: req.params,
			...(req.signal ? { signal: req.signal } : {}),
			claim: () => {
				if (claimed) return false;
				claimed = true;
				return true;
			},
			reply: (result) => {
				void Promise.resolve(result).then(
					(res) => finish(res),
					(err: unknown) =>
						finish({
							ok: false,
							code: "BRIDGE_ERROR",
							message: err instanceof Error ? err.message : String(err),
						}),
				);
			},
		};

		pi.events.emit(SLIDES_COMMAND_TOPIC, payload);
		if (!claimed) {
			finish({
				ok: false,
				code: "BRIDGE_UNAVAILABLE",
				message: "Slide Studio host bridge is not attached in this session.",
			});
			return;
		}
		timer = setTimeout(() => {
			finish({
				ok: false,
				code: "TIMEOUT",
				message: `Slide command "${req.action}" timed out after ${timeoutMs}ms.`,
			});
		}, timeoutMs);
		timer.unref?.();
	});
}

function validateWriteGuards(params: SlideEditParams): ReturnType<typeof formatErrorResult> | null {
	if (!WRITE_ACTIONS.has(params.action)) return null;
	if (!params.expectedHeadRev?.trim()) {
		return formatErrorResult(
			"INVALID_ARGS",
			`expectedHeadRev is required for slide_edit action "${params.action}". Call slide_inspect first to read the current headRevId.`,
		);
	}
	if (!params.summary?.trim()) {
		return formatErrorResult(
			"INVALID_ARGS",
			`summary is required for slide_edit action "${params.action}" so revision history records a clear description.`,
		);
	}
	return null;
}

export function makeSlideInspectTool(
	pi: Pick<ExtensionAPI, "events">,
): ToolDefinition<typeof slideInspectParams> {
	return {
		name: SLIDE_INSPECT_TOOL,
		label: "Slide inspect",
		exposure: "deferred",
		namespace: SLIDES_DOMAIN_NAMESPACE,
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		description:
			"Read-only inspection for Slide Studio presentations (演示/幻灯片/修改历史): fetch deck_status (headRevId, slides, recentUserEdits, lockedByUser), inspect_slide (structured elements with bbox, pptxTier, nativePayloadKind without reading raw SVG), list_history, or diff_revisions.",
		parameters: slideInspectParams,
		execute: async (_id, params: SlideInspectParams, signal, _update, ctx) => {
			const res = await dispatchSlidesCommand(pi, {
				tool: SLIDE_INSPECT_TOOL,
				action: params.action,
				cwd: ctx.cwd,
				params: params as unknown as Record<string, unknown>,
				signal,
			});
			return res.ok ? formatSuccessResult(res.data) : formatErrorResult(res.code, res.message, res.details);
		},
	};
}

export function makeSlideEditTool(pi: Pick<ExtensionAPI, "events">): ToolDefinition<typeof slideEditParams> {
	return {
		name: SLIDE_EDIT_TOOL,
		label: "Slide edit",
		exposure: "deferred",
		namespace: SLIDES_DOMAIN_NAMESPACE,
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
		description:
			"Deterministic Slide Studio editing and native PPTX export (幻灯片编辑/演讲备注/页面重排/里程碑/版本回滚/导出原生 PPTX): patch_elements, update_notes, manage_slides, checkpoint, rollback, or export_pptx. All write actions require expectedHeadRev and summary, enforce optimistic locking and user edit protection.",
		parameters: slideEditParams,
		execute: async (_id, params: SlideEditParams, signal, _update, ctx) => {
			const validationErr = validateWriteGuards(params);
			if (validationErr) return validationErr;
			const timeoutMs = params.action === "export_pptx" ? EXPORT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
			const res = await dispatchSlidesCommand(
				pi,
				{
					tool: SLIDE_EDIT_TOOL,
					action: params.action,
					cwd: ctx.cwd,
					params: params as unknown as Record<string, unknown>,
					signal,
				},
				timeoutMs,
			);
			return res.ok ? formatSuccessResult(res.data) : formatErrorResult(res.code, res.message, res.details);
		},
	};
}

export function registerSlidesEditTool(pi: ExtensionAPI): void {
	pi.registerTool(makeSlideEditTool(pi));
}

export function registerSlidesTools(pi: ExtensionAPI): void {
	pi.registerTool(makeSlideInspectTool(pi));
	pi.registerTool(makeSlideEditTool(pi));
}
