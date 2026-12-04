import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type {
	AgentToolResult,
	EventBus,
	ExtensionAPI,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const DELIVER_TOOL = "deliver_files" as const;
export const MAX_DELIVERED_FILES = 12;
export const DELIVERY_CHECK_CHANNEL = "drone:delivery-check/v1" as const;
export const PI_BOTS_HANDOFF_QUERY_CHANNEL = "pi-bots:handoff.query/v1" as const;
export const PI_BOTS_HANDOFF_VERIFY_CHANNEL = "pi-bots:handoff.verify/v1" as const;

interface PiBotsHandoffQueryReply {
	found?: boolean;
	handoff?: {
		id?: string;
		bundledReview?: boolean;
		verdict?: string;
	};
	signed?: boolean;
	signatureValid?: boolean;
	filesUnchanged?: boolean;
	changedFiles?: string[];
	note?: string;
}

function isAnalysisResultPath(filePath: string): boolean {
	const normalized = filePath.replaceAll("\\", "/");
	return /(?:^|\/)analysis-results\/[^/]+\/.+/u.test(normalized);
}

async function queryPiBotsReview(
	events: Pick<EventBus, "emit"> | undefined,
	filePath: string,
): Promise<{ claimed: boolean; value?: PiBotsHandoffQueryReply }> {
	if (!events) return { claimed: false };
	const replies: unknown[] = [];
	const reply = Object.freeze((value: unknown) => {
		replies.push(value);
	});
	events.emit(PI_BOTS_HANDOFF_QUERY_CHANNEL, Object.freeze({ v: 1, filePath, reply }));
	if (replies.length === 0) return { claimed: false };
	return { claimed: true, value: (await replies[0]) as PiBotsHandoffQueryReply };
}

async function hasHostHandoffVerifier(events: Pick<EventBus, "emit"> | undefined): Promise<boolean> {
	if (!events) return false;
	let claimed = false;
	const reply = Object.freeze((_value: unknown) => {
		claimed = true;
	});
	events.emit(
		PI_BOTS_HANDOFF_VERIFY_CHANNEL,
		Object.freeze({ v: 1, handoffId: "", runId: "", payload: {}, signature: "", reply }),
	);
	return claimed;
}

async function checkReviewViaPiBots(
	events: Pick<EventBus, "emit"> | undefined,
	paths: readonly string[],
): Promise<{
	ok: boolean;
	error?: string;
	reviewed?: Record<string, { independent: boolean }>;
	unsignedReview?: boolean;
}> {
	const analysisPaths = paths.filter(isAnalysisResultPath);
	if (analysisPaths.length === 0) return { ok: true };
	const reviewed: Record<string, { independent: boolean }> = {};
	let unsignedReview = false;
	let hostVerifierPresent: boolean | undefined;
	for (const filePath of analysisPaths) {
		const query = await queryPiBotsReview(events, filePath);
		if (!query.claimed) return { ok: true };
		const res = query.value;
		if (!res?.found || !res.handoff) {
			return {
				ok: false,
				error: `deliver_files refused: no completed review handoff found for ${filePath}. Hand it to the review bot first.`,
			};
		}
		if (!res.handoff.bundledReview) {
			return {
				ok: false,
				error: `deliver_files refused: ${filePath} was not reviewed by the bundled review bot.`,
			};
		}
		if (res.handoff.verdict !== "pass") {
			return {
				ok: false,
				error: `deliver_files refused: latest review for ${filePath} reported "${res.handoff.verdict ?? "unknown"}" (must be "pass").`,
			};
		}
		if (!res.filesUnchanged) {
			return {
				ok: false,
				error: `deliver_files refused: ${filePath} changed after review and must be reviewed again.`,
			};
		}
		if (res.signed) {
			if (res.signatureValid !== true) {
				return {
					ok: false,
					error: `deliver_files refused: review handoff signature for ${filePath} is invalid (${res.note ?? "verification failed"}).`,
				};
			}
			reviewed[filePath] = { independent: true };
		} else {
			hostVerifierPresent ??= await hasHostHandoffVerifier(events);
			if (hostVerifierPresent) {
				return {
					ok: false,
					error: `deliver_files refused: review handoff for ${filePath} is unsigned, but this host requires signed reviews.`,
				};
			}
			unsignedReview = true;
			reviewed[filePath] = { independent: false };
		}
	}
	return { ok: true, reviewed, unsignedReview };
}

export interface DeliveryCheckResponse {
	ok: boolean;
	reviewed?: Record<string, { independent: boolean }>;
	error?: string;
}

export interface DeliveryCheckRequest {
	v: 1;
	paths: string[];
	ref: string;
	cwd: string;
	/**
	 * Claim responsibility for checking this delivery synchronously during `emit`.
	 * Returns a private single-use reply callback for this claimer so another listener on
	 * `pi.events` cannot race or spoof `{ ok: true }` to bypass the host DeliveryGate.
	 */
	claim(): (response: DeliveryCheckResponse) => void;
}

export const deliverFilesParams = Type.Object({
	files: Type.Array(
		Type.Object({
			path: Type.String({
				minLength: 1,
				description: "File path: absolute, relative to the working directory, or ~",
			}),
			title: Type.Optional(
				Type.String({ maxLength: 120, description: "Short title shown on the delivery card" }),
			),
			description: Type.Optional(
				Type.String({ maxLength: 400, description: "One-sentence summary of the file" }),
			),
		}),
		{ minItems: 1, maxItems: MAX_DELIVERED_FILES },
	),
});

export interface DeliverFilesDetails {
	files: Array<{
		path: string;
		title: string;
		description?: string;
		bytes: number;
		review?: { independent: boolean };
	}>;
}

const UNICODE_SPACES = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\uFEFF]/g;

export function resolveDeliverPath(rawPath: string, cwd: string, home: string = homedir()): string {
	let p = rawPath.replace(UNICODE_SPACES, " ");
	if (p === "~") p = home;
	else if (p.startsWith("~/")) p = join(home, p.slice(2));
	return isAbsolute(p) ? p : resolve(cwd, p);
}

/**
 * Request host delivery-gate verification over `pi.events` (`drone:delivery-check/v1`).
 * - If no host listener calls `claim()` synchronously (plain Pi), resolves to `{ ok: true }`.
 * - Each `claim()` receives a private single-use `reply` callback; all claimers must reply
 *   and any `{ ok: false }` rejects delivery (never degraded or bypassed by another listener).
 */
async function checkWithHost(
	events: Pick<EventBus, "emit"> | undefined,
	paths: string[],
	ref: string,
	cwd: string,
): Promise<DeliveryCheckResponse> {
	if (!events) return { ok: true };
	const claims: Promise<DeliveryCheckResponse>[] = [];
	const request: DeliveryCheckRequest = {
		v: 1,
		paths,
		ref,
		cwd,
		claim() {
			let settled = false;
			let resolveClaim!: (response: DeliveryCheckResponse) => void;
			claims.push(
				new Promise<DeliveryCheckResponse>((res) => {
					resolveClaim = res;
				}),
			);
			return (response) => {
				if (settled) return;
				settled = true;
				resolveClaim(response);
			};
		},
	};
	events.emit(DELIVERY_CHECK_CHANNEL, request);
	if (claims.length === 0) return { ok: true };
	const responses = await Promise.all(claims);
	for (const response of responses) {
		if (!response.ok) return response;
	}
	// Only the first claimer (host DeliveryGate, attached before any extensions load) may supply
	// `reviewed` trust badges; later listeners may still veto via `{ ok: false }` but cannot forge
	// or overwrite `independent: true`.
	const hostReviewed = responses[0]?.reviewed;
	return hostReviewed && Object.keys(hostReviewed).length > 0
		? { ok: true, reviewed: { ...hostReviewed } }
		: { ok: true };
}

/**
 * `deliver_files` tool: validates files exist, checks with the host delivery gate if present,
 * and returns card metadata in `details`.
 */
export function makeDeliverFilesTool(
	events?: Pick<EventBus, "emit">,
): ToolDefinition<typeof deliverFilesParams> {
	return {
		name: DELIVER_TOOL,
		label: "Deliver Files",
		description:
			"Hand finished deliverables (reports, figures, tables, notebooks) to the user as cards they can open. Call once at the end of a task with the final files only — not intermediate or scratch files.",
		promptSnippet: "deliver_files({files:[{path,title,description}]})",
		parameters: deliverFilesParams,
		execute: async (
			toolCallId,
			params,
			_signal,
			_onUpdate,
			ctx,
		): Promise<AgentToolResult<DeliverFilesDetails>> => {
			const files: DeliverFilesDetails["files"] = [];
			const missing: string[] = [];
			for (const f of params.files) {
				const path = resolveDeliverPath(f.path, ctx.cwd);
				const info = await stat(path).catch(() => null);
				if (!info?.isFile()) {
					missing.push(f.path);
					continue;
				}
				files.push({
					path,
					title: f.title?.trim() || (path.split(/[\\/]/).pop() ?? path),
					...(f.description ? { description: f.description } : {}),
					bytes: info.size,
				});
			}
			if (missing.length) throw new Error(`deliver_files: not found or not a file: ${missing.join(", ")}`);
			const check = await checkWithHost(
				events,
				files.map((file) => file.path),
				`deliver:${toolCallId}`,
				ctx.cwd,
			);
			if (!check.ok) {
				throw new Error(check.error || "deliver_files refused by host delivery gate.");
			}
			const piBotsCheck = check.reviewed
				? { ok: true, unsignedReview: false }
				: await checkReviewViaPiBots(
						events,
						files.map((file) => file.path),
					);
			if (!piBotsCheck.ok) {
				throw new Error(piBotsCheck.error || "deliver_files refused by review delivery gate.");
			}
			const reviewMap = check.reviewed ?? piBotsCheck.reviewed;
			if (reviewMap) {
				for (const file of files) {
					const review = reviewMap[file.path];
					if (review) file.review = review;
				}
			}
			const unsignedSuffix = piBotsCheck.unsignedReview ? "（未签名复核）" : "";
			return {
				content: [
					{
						type: "text",
						text: `Delivered ${files.length} file(s) to the user: ${files.map((f) => f.title).join(", ")}${unsignedSuffix}`,
					},
				],
				details: { files },
			};
		},
	};
}

export function registerDeliverFiles(pi: ExtensionAPI): void {
	pi.registerTool(makeDeliverFilesTool(pi.events));
}
