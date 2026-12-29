import {
	assertNoForbiddenKeys,
	isDroneSafeMode,
	scanHarnessText,
	type UiCustomizationUpdatedEvent,
	type UiOverrideScope,
	type UiSpecV1,
} from "@gyoungwe/drone-contracts";
import type { PermissionConfirm } from "@gyoungwe/drone-contracts/permissions";
import { emitUiCustomizationUpdated } from "./ui-custom-events";
import { validateUiOverridesPayload } from "./ui-overrides-schema";
import { createUiOverridesStore } from "./ui-overrides-store";
import { autoFixUiSpec } from "./ui-spec-autofix";
import { analyzeUiSpecGraph, isSafeViewId } from "./ui-spec-schema";
import { createUiViewsStore } from "./ui-views-store";

const VIEW_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;

export interface UiCustomToolsDeps {
	readonly agentDir: string;
	readonly cwd: string;
	readonly confirm?: PermissionConfirm;
	readonly isSafeMode?: () => boolean;
	readonly onUpdated?: (event: UiCustomizationUpdatedEvent) => void;
}

export type PreparedUiProposal =
	| {
			readonly kind: "l1_override";
			readonly scope: UiOverrideScope;
			readonly data: ReturnType<typeof validateUiOverridesPayload>;
			readonly summary: string;
			readonly preview: string;
			readonly warnings: readonly string[];
	  }
	| {
			readonly kind: "l2_view";
			readonly scope: UiOverrideScope;
			readonly spec: UiSpecV1;
			readonly summary: string;
			readonly preview: string;
			readonly warnings: readonly string[];
	  }
	| {
			readonly kind: "l2_delete";
			readonly scope: UiOverrideScope;
			readonly viewId: string;
			readonly summary: string;
			readonly preview: string;
			readonly warnings: readonly string[];
	  };

function prepareL1Proposal(
	deps: UiCustomToolsDeps,
	scope: UiOverrideScope,
	patch: unknown,
	rawSummary: string,
): PreparedUiProposal {
	const data = validateUiOverridesPayload(patch, scope);
	const store = createUiOverridesStore(deps.agentDir, { cwd: deps.cwd, safeMode: false });
	if (scope === "project" && !store.get().projectTrusted) throw new Error("PROJECT_UNTRUSTED");
	const fields = Object.keys(data).filter((k) => k !== "schemaVersion");
	const summary = rawSummary || `Update ${scope} L1 UI overrides (${fields.join(", ") || "reset"})`;
	return {
		kind: "l1_override",
		scope,
		data,
		summary,
		preview: `Target: L1 UI overrides (${scope})\nFields: ${fields.join(", ") || "none"}\nSummary: ${summary}`,
		warnings: [],
	};
}

function prepareL2ViewProposal(
	deps: UiCustomToolsDeps,
	scope: UiOverrideScope,
	rawSpec: unknown,
	rawSummary: string,
): PreparedUiProposal {
	const { spec, warnings } = autoFixUiSpec(rawSpec);
	const store = createUiViewsStore(deps.agentDir, { cwd: deps.cwd, safeMode: false });
	if (scope === "project" && !store.list().projectTrusted) throw new Error("PROJECT_UNTRUSTED");
	const stats = analyzeUiSpecGraph(spec);
	const actionKinds = [...new Set(Object.values(spec.actions ?? {}).map((a) => a.kind))];
	const summary = rawSummary || `Save L2 view "${spec.title}" (${spec.id})`;
	const preview = [
		`Target: L2 declarative view "${spec.title}" (${spec.id})`,
		`Scope: ${scope} · Mounts: ${spec.mounts.join(", ")}`,
		`Elements: ${stats.elementCount} (depth ${stats.maxDepth}) · Primitives: ${stats.primitiveTypes.join(", ")}`,
		`Actions: ${actionKinds.length > 0 ? actionKinds.join(", ") : "none"}`,
		...(warnings.length > 0 ? [`Autofix warnings: ${warnings.join("; ")}`] : []),
	].join("\n");
	return { kind: "l2_view", scope, spec, summary, preview, warnings };
}

function prepareL2DeleteProposal(
	deps: UiCustomToolsDeps,
	scope: UiOverrideScope,
	rawViewId: unknown,
	rawSummary: string,
): PreparedUiProposal {
	const viewId = typeof rawViewId === "string" ? rawViewId.trim() : "";
	if (!viewId || !VIEW_ID_RE.test(viewId) || !isSafeViewId(viewId)) throw new Error("Invalid viewId");
	const current = createUiViewsStore(deps.agentDir, { cwd: deps.cwd, safeMode: false }).list();
	if (scope === "project" && !current.projectTrusted) throw new Error("PROJECT_UNTRUSTED");
	if (!current.views.some((v) => v.spec.id.toLowerCase() === viewId.toLowerCase() && v.scope === scope)) {
		throw new Error(`UI view not found in ${scope} scope: ${viewId}`);
	}
	const summary = rawSummary || `Delete L2 view ${viewId}`;
	return {
		kind: "l2_delete",
		scope,
		viewId,
		summary,
		preview: `Target: Delete L2 view "${viewId}"\nScope: ${scope}\nSummary: ${summary}`,
		warnings: [],
	};
}

export function prepareUiProposal(deps: UiCustomToolsDeps, rawParams: unknown): PreparedUiProposal {
	assertNoForbiddenKeys(rawParams, "uiProposal");
	if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
		throw new Error("Proposal parameters must be a plain object");
	}
	const input = rawParams as Record<string, unknown>;
	const scope = input.scope;
	if (scope !== "global" && scope !== "project") throw new Error("scope must be 'global' or 'project'");
	const rawSummary = typeof input.summary === "string" ? input.summary.trim() : "";
	if (rawSummary) scanHarnessText(rawSummary, "uiProposal.summary");

	if (input.kind === "l1_override") return prepareL1Proposal(deps, scope, input.patch, rawSummary);
	if (input.kind === "l2_view") return prepareL2ViewProposal(deps, scope, input.spec, rawSummary);
	if (input.kind === "l2_delete") return prepareL2DeleteProposal(deps, scope, input.viewId, rawSummary);
	throw new Error("kind must be 'l1_override', 'l2_view', or 'l2_delete'");
}

export function commitUiProposal(deps: UiCustomToolsDeps, proposal: PreparedUiProposal) {
	if (deps.isSafeMode?.() ?? isDroneSafeMode()) throw new Error("SAFE_MODE_ACTIVE");
	const notify = (event: UiCustomizationUpdatedEvent) => {
		emitUiCustomizationUpdated(event);
		deps.onUpdated?.(event);
	};
	if (proposal.kind === "l1_override") {
		const snapshot = createUiOverridesStore(deps.agentDir, { cwd: deps.cwd, safeMode: false }).save(
			proposal.scope,
			proposal.data,
			proposal.summary,
		);
		notify({
			type: "ui_customization_updated",
			target: "overrides",
			scope: proposal.scope,
			action: "save",
			updatedAt: Date.now(),
		});
		return { applied: true, kind: proposal.kind, scope: proposal.scope, status: snapshot.status };
	}
	const viewsStore = createUiViewsStore(deps.agentDir, { cwd: deps.cwd, safeMode: false });
	if (proposal.kind === "l2_view") {
		const snapshot = viewsStore.save(proposal.scope, proposal.spec, proposal.summary);
		notify({
			type: "ui_customization_updated",
			target: "views",
			scope: proposal.scope,
			viewId: proposal.spec.id,
			action: "save",
			updatedAt: Date.now(),
		});
		return {
			applied: true,
			kind: proposal.kind,
			scope: proposal.scope,
			viewId: proposal.spec.id,
			status: snapshot.status,
			warnings: proposal.warnings,
		};
	}
	const snapshot = viewsStore.delete(proposal.scope, proposal.viewId, proposal.summary);
	notify({
		type: "ui_customization_updated",
		target: "views",
		scope: proposal.scope,
		viewId: proposal.viewId,
		action: "delete",
		updatedAt: Date.now(),
	});
	return {
		applied: true,
		kind: proposal.kind,
		scope: proposal.scope,
		viewId: proposal.viewId,
		status: snapshot.status,
	};
}
