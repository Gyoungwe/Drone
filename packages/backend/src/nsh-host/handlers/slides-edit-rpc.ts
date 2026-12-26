import type * as proto from "@gyoungwe/drone-contracts/nsh-protocol";
import { NshHostError, type RpcHandler } from "../types";
import type { SlidesMutationService } from "./slides-mutation-service";

function asObj(raw: unknown): Record<string, unknown> {
	if (raw === undefined || raw === null) return {};
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new NshHostError("INVALID_ARGS", "Expected object params");
	}
	return raw as Record<string, unknown>;
}

function requirePositiveInt(raw: unknown, field: string): number {
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
		throw new NshHostError("INVALID_ARGS", `${field} must be a positive integer`);
	}
	return raw;
}

export function createSlideEditRpcHandlers(mutation: SlidesMutationService): Record<string, RpcHandler> {
	return {
		"slides.inspectSlide": (raw) => {
			const input = asObj(raw);
			return mutation.inspectSlide(
				String(input.deckId ?? ""),
				requirePositiveInt(input.slideIndex, "slideIndex"),
			);
		},
		"slides.listHistory": (raw) => {
			const input = asObj(raw);
			return mutation.listHistory(String(input.deckId ?? ""), {
				limit: typeof input.limit === "number" ? input.limit : undefined,
				slideId: typeof input.slideId === "string" ? input.slideId : undefined,
			});
		},
		"slides.diffRevisions": (raw) => {
			const input = asObj(raw);
			return mutation.diffRevisions(
				String(input.deckId ?? ""),
				String(input.fromRev ?? ""),
				String(input.toRev ?? ""),
				typeof input.slideId === "string" ? input.slideId : undefined,
			);
		},
		"slides.patchElements": (raw) =>
			mutation.patchElements(asObj(raw) as unknown as proto.SlidePatchElementsParams),
		"slides.manageSlides": (raw) =>
			mutation.manageSlides(asObj(raw) as unknown as proto.SlideManageSlidesParams),
		"slides.undo": (raw) => {
			const input = asObj(raw);
			return mutation.undo(
				String(input.deckId ?? ""),
				typeof input.expectedHeadRev === "string" ? input.expectedHeadRev : undefined,
			);
		},
		"slides.redo": (raw) => {
			const input = asObj(raw);
			return mutation.redo(
				String(input.deckId ?? ""),
				typeof input.expectedHeadRev === "string" ? input.expectedHeadRev : undefined,
			);
		},
		"slides.rollback": (raw) => mutation.rollback(asObj(raw) as unknown as proto.SlideRollbackParams),
		"slides.checkpoint": (raw) => {
			const input = asObj(raw);
			return mutation.checkpoint({
				deckId: String(input.deckId ?? ""),
				label: String(input.label ?? ""),
				expectedHeadRev: typeof input.expectedHeadRev === "string" ? input.expectedHeadRev : undefined,
				actor: input.actor as proto.SlideRevisionActor | undefined,
			});
		},
		"slides.setSlideLock": (raw) => mutation.setSlideLock(asObj(raw) as unknown as proto.SlideSetLockParams),
		"slides.exportPptx": (raw) => mutation.exportPptx(asObj(raw) as unknown as proto.SlideExportNativeParams),
	};
}
