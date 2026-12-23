import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import type {
	AgentToolResult,
	EventBus,
	ExtensionAPI,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type DanglingReference,
	type DeliveryAuditSummary,
	runDeliveryPreflight,
} from "./deliver-preflight.ts";
import {
	checkReviewViaPiBots,
	PI_BOTS_HANDOFF_QUERY_CHANNEL,
	PI_BOTS_HANDOFF_VERIFY_CHANNEL,
} from "./review-gate.ts";

export const DELIVER_TOOL = "deliver_files" as const;
export const MAX_DELIVERED_FILES = 12;
export const DELIVERY_CHECK_CHANNEL = "drone:delivery-check/v1" as const;
export { DELIVERY_DOC_PROFILES, type DeliveryDocProfile } from "./doc-profile.ts";
export {
	type DanglingReference,
	type DeliveryAuditSummary,
	PI_BOTS_HANDOFF_QUERY_CHANNEL,
	PI_BOTS_HANDOFF_VERIFY_CHANNEL,
	runDeliveryPreflight,
};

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

export type DeliverableKind =
	| "document"
	| "report"
	| "figure"
	| "table"
	| "data"
	| "script"
	| "notebook"
	| "other";

const deliverableKindSchema = Type.Union(
	[
		Type.Literal("document"),
		Type.Literal("report"),
		Type.Literal("figure"),
		Type.Literal("table"),
		Type.Literal("data"),
		Type.Literal("script"),
		Type.Literal("notebook"),
		Type.Literal("other"),
	],
	{ description: "Artifact category: document, report, figure, table, data, script, notebook, or other" },
);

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
			kind: Type.Optional(deliverableKindSchema),
			docProfile: Type.Optional(
				Type.Union([
					Type.Literal("empirical_manuscript"),
					Type.Literal("empirical_report"),
					Type.Literal("prospective_proposal"),
					Type.Literal("literature_survey"),
					Type.Literal("general_doc"),
				]),
			),
			primary: Type.Optional(
				Type.Boolean({ description: "Set true for the main report or primary deliverable of this turn" }),
			),
		}),
		{ minItems: 1, maxItems: MAX_DELIVERED_FILES },
	),
});

export interface DeliverFilesDetails {
	files: Array<{
		path: string;
		relativePath?: string;
		title: string;
		description?: string;
		bytes: number;
		ext?: string;
		kind: DeliverableKind;
		primary?: boolean;
		exists: true;
		review?: { independent: boolean };
	}>;
	deliveryAudit?: DeliveryAuditSummary;
	unverifiedDraft?: boolean;
}

const EXT_TO_KIND: Readonly<Record<string, DeliverableKind>> = {
	MD: "document",
	DOCX: "document",
	DOC: "document",
	PDF: "document",
	RTF: "document",
	ODT: "document",
	TEX: "document",
	HTML: "document",
	HTM: "document",
	PPTX: "document",
	PPT: "document",
	PNG: "figure",
	SVG: "figure",
	JPG: "figure",
	JPEG: "figure",
	WEBP: "figure",
	TIF: "figure",
	TIFF: "figure",
	EPS: "figure",
	GIF: "figure",
	CSV: "table",
	TSV: "table",
	XLSX: "table",
	XLS: "table",
	ODS: "table",
	JSON: "data",
	JSONL: "data",
	PARQUET: "data",
	H5: "data",
	H5AD: "data",
	RDS: "data",
	RDATA: "data",
	FASTA: "data",
	FA: "data",
	FASTQ: "data",
	FQ: "data",
	VCF: "data",
	BED: "data",
	BAM: "data",
	GFF: "data",
	GTF: "data",
	TXT: "data",
	XML: "data",
	YAML: "data",
	YML: "data",
	ZIP: "data",
	GZ: "data",
	TAR: "data",
	PY: "script",
	R: "script",
	SH: "script",
	BASH: "script",
	ZSH: "script",
	TS: "script",
	TSX: "script",
	JS: "script",
	MJS: "script",
	CJS: "script",
	PL: "script",
	JL: "script",
	SQL: "script",
	IPYNB: "notebook",
	RMD: "notebook",
	QMD: "notebook",
};

export function inferDeliverableKind(ext?: string): DeliverableKind {
	if (!ext) return "other";
	return EXT_TO_KIND[ext.replace(/^\./, "").toUpperCase()] ?? "other";
}

function toPosixRelativePath(filePath: string, cwd: string): string | undefined {
	const rel = relative(resolve(cwd), filePath);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
	return rel.replaceAll("\\", "/");
}

const UNICODE_SPACES = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\uFEFF]/g;

export function resolveDeliverPath(rawPath: string, cwd: string, home: string = homedir()): string {
	let p = rawPath.replaceAll(UNICODE_SPACES, " ");
	if (p === "~") p = home;
	else if (p.startsWith("~/")) p = join(home, p.slice(2));
	return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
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

async function collectDeliverFiles(
	entries: ReadonlyArray<{
		path: string;
		title?: string;
		description?: string;
		kind?: DeliverableKind;
		primary?: boolean;
	}>,
	cwd: string,
): Promise<DeliverFilesDetails["files"]> {
	const files: DeliverFilesDetails["files"] = [];
	const missing: string[] = [];
	for (const f of entries) {
		const path = resolveDeliverPath(f.path, cwd);
		const info = await stat(path).catch(() => null);
		if (!info?.isFile()) {
			missing.push(f.path);
			continue;
		}
		const ext = extname(path).replace(/^\./, "").toUpperCase() || undefined;
		const relativePath = toPosixRelativePath(path, cwd);
		files.push({
			path,
			...(relativePath ? { relativePath } : {}),
			title: f.title?.trim() || (path.split(/[\\/]/).pop() ?? path),
			...(f.description ? { description: f.description } : {}),
			bytes: info.size,
			...(ext ? { ext } : {}),
			kind: f.kind ?? inferDeliverableKind(ext),
			...(typeof f.primary === "boolean" ? { primary: f.primary } : {}),
			exists: true,
		});
	}
	if (missing.length) throw new Error(`deliver_files: not found or not a file: ${missing.join(", ")}`);
	return files;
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
		promptSnippet: "deliver_files({files:[{path,title,description,kind,primary}]})",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		parameters: deliverFilesParams,
		execute: async (
			toolCallId,
			params,
			_signal,
			_onUpdate,
			ctx,
		): Promise<AgentToolResult<DeliverFilesDetails>> => {
			const files = await collectDeliverFiles(params.files, ctx.cwd);
			const paths = files.map((file) => file.path);
			const check = await checkWithHost(events, paths, `deliver:${toolCallId}`, ctx.cwd);
			if (!check.ok) {
				throw new Error(check.error || "deliver_files refused by host delivery gate.");
			}
			const piBotsCheck = check.reviewed
				? { ok: true, unsignedReview: false, unverifiedDraft: false }
				: await checkReviewViaPiBots(events, paths);
			if (!piBotsCheck.ok) {
				throw new Error(piBotsCheck.error || "deliver_files refused by review delivery gate.");
			}
			const reviewMap = check.reviewed ?? piBotsCheck.reviewed;
			if (reviewMap && !piBotsCheck.unverifiedDraft) {
				for (const file of files) {
					const review = reviewMap[file.path];
					if (review) file.review = review;
				}
			}
			const profiles = Object.fromEntries(
				params.files.flatMap((e, i) => (paths[i] && e.docProfile ? [[paths[i], e.docProfile]] : [])),
			);
			const deliveryAudit = await runDeliveryPreflight(paths, ctx.cwd, { docProfiles: profiles });
			const unsignedSuffix = piBotsCheck.unsignedReview ? "（未签名复核）" : "";
			const draftSuffix = piBotsCheck.unverifiedDraft ? "（未验证草稿：无独立审核者，未授予通过标识）" : "";
			const auditSuffix =
				deliveryAudit && deliveryAudit.warnings.length > 0
					? `\nDelivery preflight warnings (${deliveryAudit.warnings.length}): ${deliveryAudit.warnings.join("; ")}`
					: "";
			const details: DeliverFilesDetails = {
				files,
				...(deliveryAudit ? { deliveryAudit } : {}),
				...(piBotsCheck.unverifiedDraft ? { unverifiedDraft: true } : {}),
			};
			return {
				content: [
					{
						type: "text",
						text: `Delivered ${files.length} file(s) to the user: ${files.map((f) => f.title).join(", ")}${unsignedSuffix}${draftSuffix}${auditSuffix}`,
					},
				],
				details,
			};
		},
	};
}

export function registerDeliverFiles(pi: ExtensionAPI): void {
	pi.registerTool(makeDeliverFilesTool(pi.events));
}
