import type * as proto from "@gyoungwe/drone-contracts/nsh-protocol";
import type { SlidesMutationService } from "../nsh-host/handlers/slides-mutation-service";
import { NshHostError } from "../nsh-host/types";

export function asNonEmptyStr(raw: unknown): string | undefined {
	return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function requirePositiveInt(raw: unknown, field: string): number {
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
		throw new NshHostError("INVALID_ARGS", `${field} must be a positive integer`);
	}
	return raw;
}

function requireNonEmptyStr(raw: unknown, field: string): string {
	const val = asNonEmptyStr(raw);
	if (!val) throw new NshHostError("INVALID_ARGS", `${field} is required`);
	return val;
}

function buildManageOp(params: Readonly<Record<string, unknown>>): proto.SlideManageOp {
	const op = asNonEmptyStr(params.op);
	if (op === "reorder") {
		if (!Array.isArray(params.order) || !params.order.every((v) => typeof v === "string")) {
			throw new NshHostError("INVALID_ARGS", "order must be an array of slide IDs");
		}
		return { op: "reorder", order: params.order };
	}
	if (op === "duplicate")
		return { op: "duplicate", slideIndex: requirePositiveInt(params.slideIndex, "slideIndex") };
	if (op === "delete")
		return { op: "delete", slideIndex: requirePositiveInt(params.slideIndex, "slideIndex") };
	if (op === "insert_blank") {
		const pageRole = asNonEmptyStr(params.pageRole) as
			| "cover"
			| "toc"
			| "section"
			| "content"
			| "ending"
			| undefined;
		return {
			op: "insert_blank",
			...(typeof params.insertAfter === "number" ? { insertAfter: params.insertAfter } : {}),
			...(asNonEmptyStr(params.title) ? { title: asNonEmptyStr(params.title) } : {}),
			...(pageRole ? { pageRole } : {}),
		};
	}
	throw new NshHostError("INVALID_ARGS", `Unsupported manage_slides op: ${String(params.op ?? "")}`);
}

export async function runSlidesInspectAction(
	mutation: SlidesMutationService,
	action: string,
	deckId: string,
	params: Readonly<Record<string, unknown>>,
): Promise<unknown> {
	if (action === "deck_status") return mutation.inspectDeckStatus(deckId);
	if (action === "inspect_slide") {
		return mutation.inspectSlide(deckId, requirePositiveInt(params.slideIndex, "slideIndex"));
	}
	if (action === "list_history") {
		return mutation.listHistory(deckId, {
			...(typeof params.limit === "number" ? { limit: params.limit } : {}),
			...(asNonEmptyStr(params.slideId) ? { slideId: asNonEmptyStr(params.slideId) } : {}),
		});
	}
	if (action === "diff_revisions") {
		return mutation.diffRevisions(
			deckId,
			requireNonEmptyStr(params.fromRev, "fromRev"),
			requireNonEmptyStr(params.toRev, "toRev"),
			asNonEmptyStr(params.slideId),
		);
	}
	throw new NshHostError("FORBIDDEN_ACTION", `slide_inspect does not allow action "${action}"`);
}

function runExportPptxAction(
	mutation: SlidesMutationService,
	deckId: string,
	params: Readonly<Record<string, unknown>>,
): Promise<unknown> {
	return mutation.exportPptx({
		deckId,
		...(params.mode === "native" || params.mode === "roundtrip" ? { mode: params.mode } : {}),
		...(typeof params.nativeChartsAndTables === "boolean"
			? { nativeChartsAndTables: params.nativeChartsAndTables }
			: {}),
		...(params.pptxStructure === "flat" || params.pptxStructure === "structured"
			? { pptxStructure: params.pptxStructure }
			: {}),
		...(asNonEmptyStr(params.outputName) ? { outputName: asNonEmptyStr(params.outputName) } : {}),
	});
}

export async function runSlidesEditAction(
	mutation: SlidesMutationService,
	action: string,
	deckId: string,
	params: Readonly<Record<string, unknown>>,
): Promise<unknown> {
	if (action === "export_pptx") return runExportPptxAction(mutation, deckId, params);
	const expectedHeadRev = requireNonEmptyStr(params.expectedHeadRev, "expectedHeadRev");
	const summary = requireNonEmptyStr(params.summary, "summary");
	const acknowledgeUserEditRev = asNonEmptyStr(params.acknowledgeUserEditRev);

	if (action === "patch_elements") {
		if (!Array.isArray(params.ops) || params.ops.length === 0) {
			throw new NshHostError("INVALID_ARGS", "ops must be a non-empty array");
		}
		return mutation.patchElements({
			deckId,
			slideIndex: requirePositiveInt(params.slideIndex, "slideIndex"),
			ops: params.ops as proto.SlideElementOp[],
			expectedHeadRev,
			...(acknowledgeUserEditRev ? { acknowledgeUserEditRev } : {}),
			summary,
			actor: "agent",
			source: "agent_tool",
		});
	}
	if (action === "update_notes") {
		if (typeof params.markdown !== "string") {
			throw new NshHostError("INVALID_ARGS", "markdown must be a string");
		}
		return mutation.updateNotes({
			deckId,
			slideIndex: requirePositiveInt(params.slideIndex, "slideIndex"),
			content: params.markdown,
			expectedHeadRev,
			...(acknowledgeUserEditRev ? { acknowledgeUserEditRev } : {}),
			summary,
			actor: "agent",
		});
	}
	if (action === "manage_slides") {
		return mutation.manageSlides({
			deckId,
			action: buildManageOp(params),
			expectedHeadRev,
			...(acknowledgeUserEditRev ? { acknowledgeUserEditRev } : {}),
			summary,
			actor: "agent",
		});
	}
	if (action === "checkpoint") {
		return mutation.checkpoint({
			deckId,
			label: asNonEmptyStr(params.label) ?? summary,
			expectedHeadRev,
			actor: "agent",
		});
	}
	if (action === "rollback") {
		const scope = params.scope === "slide" ? "slide" : params.scope === "deck" ? "deck" : null;
		if (!scope) throw new NshHostError("INVALID_ARGS", 'scope must be "deck" or "slide"');
		return mutation.rollback({
			deckId,
			targetRev: requireNonEmptyStr(params.targetRev, "targetRev"),
			scope,
			...(scope === "slide" ? { slideIndex: requirePositiveInt(params.slideIndex, "slideIndex") } : {}),
			expectedHeadRev,
			...(acknowledgeUserEditRev ? { acknowledgeUserEditRev } : {}),
			summary,
			actor: "agent",
		});
	}
	throw new NshHostError("FORBIDDEN_ACTION", `slide_edit does not allow action "${action}"`);
}
