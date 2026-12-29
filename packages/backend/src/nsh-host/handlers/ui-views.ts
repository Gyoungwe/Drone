import {
	HISTORY_FILE_RE,
	type UiOverrideScope,
	type UiSpecMountSlot,
	type UiViewApplyImportParams,
	type UiViewDeleteParams,
	type UiViewExportParams,
	type UiViewGetParams,
	type UiViewPreviewImportParams,
	type UiViewRollbackParams,
	type UiViewSaveParams,
	type UiViewsListParams,
} from "@gyoungwe/drone-contracts";
import { isSafeViewId, UI_SPEC_MOUNT_SLOTS } from "../../ui-custom/ui-spec-schema";
import { createUiViewsStore, type UiViewsStore } from "../../ui-custom/ui-views-store";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import {
	asStrictRecord,
	mapUiError,
	optionalCwd,
	requireScope,
	resolveHostSafeModeStatus,
} from "./ui-overrides";

const VALID_MOUNTS = new Set<string>(UI_SPEC_MOUNT_SLOTS);
const VIEW_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const SHA256_RE = /^[a-f0-9]{64}$/u;

type RunViews = <T>(cwd: string | undefined, fn: (store: UiViewsStore) => T) => T;
type EmitViewUpdated = (
	scope: UiOverrideScope,
	action: "save" | "delete" | "rollback" | "import",
	viewId?: string,
) => void;

function requireViewId(raw: unknown): string {
	if (typeof raw !== "string" || !VIEW_ID_RE.test(raw) || !isSafeViewId(raw)) {
		throw new NshHostError("INVALID_PARAMS", "id must be a valid view identifier");
	}
	return raw;
}

function optionalMount(raw: unknown): UiSpecMountSlot | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string" || !VALID_MOUNTS.has(raw)) {
		throw new NshHostError("INVALID_PARAMS", "mount must be one of inline, inspector, dock, home");
	}
	return raw as UiSpecMountSlot;
}

function optionalSummary(raw: unknown): string | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "string") throw new NshHostError("INVALID_PARAMS", "summary must be a string");
	return raw;
}

function requireBundleInput(raw: unknown): string | Record<string, unknown> {
	if (typeof raw === "string") return raw;
	if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
	throw new NshHostError("INVALID_PARAMS", "bundle must be a JSON string or object");
}

function createQueryHandlers(run: RunViews): Record<string, RpcHandler> {
	return {
		"uiViews.list": (rawParams) => {
			const params = asStrictRecord(rawParams, ["cwd", "mount"]) as UiViewsListParams;
			const mount = optionalMount(params.mount);
			return run(optionalCwd(params.cwd), (store) => store.list(mount));
		},
		"uiViews.get": (rawParams) => {
			const params = asStrictRecord(rawParams, ["id", "cwd", "includeBuiltin"]) as Partial<UiViewGetParams>;
			const id = requireViewId(params.id);
			if (params.includeBuiltin !== undefined && typeof params.includeBuiltin !== "boolean") {
				throw new NshHostError("INVALID_PARAMS", "includeBuiltin must be a boolean");
			}
			return run(optionalCwd(params.cwd), (store) => store.get(id, params.includeBuiltin ?? true));
		},
		"uiViews.exportBundle": (rawParams) => {
			const params = asStrictRecord(rawParams, ["id", "cwd"]) as Partial<UiViewExportParams>;
			const id = requireViewId(params.id);
			return run(optionalCwd(params.cwd), (store) => store.exportBundle(id));
		},
		"uiViews.previewImport": (rawParams) => {
			const params = asStrictRecord(rawParams, ["bundle"]) as Partial<UiViewPreviewImportParams>;
			const bundle = requireBundleInput(params.bundle);
			return run(undefined, (store) => store.previewImport(bundle));
		},
	};
}

function handleApplyImport(run: RunViews, emitUpdated: EmitViewUpdated, rawParams: unknown) {
	const params = asStrictRecord(rawParams, [
		"scope",
		"cwd",
		"bundle",
		"expectedHash",
		"summary",
	]) as Partial<UiViewApplyImportParams>;
	const scope = requireScope(params.scope);
	const bundle = requireBundleInput(params.bundle);
	const summary = optionalSummary(params.summary);
	if (
		params.expectedHash !== undefined &&
		(typeof params.expectedHash !== "string" || !SHA256_RE.test(params.expectedHash))
	) {
		throw new NshHostError("INVALID_PARAMS", "expectedHash must be a 64-character SHA-256 hex digest");
	}
	const res = run(optionalCwd(params.cwd), (store) =>
		store.applyImport(scope, bundle, {
			...(params.expectedHash ? { expectedHash: params.expectedHash } : {}),
			...(summary ? { summary } : {}),
		}),
	);
	emitUpdated(scope, "import");
	return res;
}

function createMutationHandlers(run: RunViews, emitUpdated: EmitViewUpdated): Record<string, RpcHandler> {
	return {
		"uiViews.save": (rawParams) => {
			const params = asStrictRecord(rawParams, [
				"scope",
				"cwd",
				"spec",
				"summary",
			]) as Partial<UiViewSaveParams>;
			const scope = requireScope(params.scope);
			if (!params.spec || typeof params.spec !== "object" || Array.isArray(params.spec)) {
				throw new NshHostError("INVALID_PARAMS", "spec must be an object");
			}
			const summary = optionalSummary(params.summary);
			const res = run(optionalCwd(params.cwd), (store) => store.save(scope, params.spec, summary));
			emitUpdated(scope, "save", (params.spec as { id?: string }).id);
			return res;
		},
		"uiViews.delete": (rawParams) => {
			const params = asStrictRecord(rawParams, [
				"scope",
				"cwd",
				"id",
				"summary",
			]) as Partial<UiViewDeleteParams>;
			const scope = requireScope(params.scope);
			const id = requireViewId(params.id);
			const summary = optionalSummary(params.summary);
			const res = run(optionalCwd(params.cwd), (store) => store.delete(scope, id, summary));
			emitUpdated(scope, "delete", id);
			return res;
		},
		"uiViews.rollback": (rawParams) => {
			const params = asStrictRecord(rawParams, [
				"scope",
				"cwd",
				"snapshotId",
			]) as Partial<UiViewRollbackParams>;
			const scope = requireScope(params.scope);
			if (typeof params.snapshotId !== "string" || !HISTORY_FILE_RE.test(params.snapshotId)) {
				throw new NshHostError("INVALID_PARAMS", "snapshotId must be a valid snapshot identifier");
			}
			const res = run(optionalCwd(params.cwd), (store) => store.rollback(scope, params.snapshotId as string));
			emitUpdated(scope, "rollback");
			return res;
		},
		"uiViews.applyImport": (rawParams) => handleApplyImport(run, emitUpdated, rawParams),
	};
}

export function createUiViewsHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const run: RunViews = (cwd, fn) => {
		try {
			const safeMode = resolveHostSafeModeStatus(ctx).active;
			return fn(createUiViewsStore(ctx.agentDir, { cwd, safeMode }));
		} catch (error) {
			mapUiError(error);
		}
	};
	const emitUpdated: EmitViewUpdated = (scope, action, viewId) => {
		ctx.emitEvent({
			type: "ui_customization_updated",
			target: "views",
			scope,
			...(viewId ? { viewId } : {}),
			action,
			updatedAt: Date.now(),
		});
	};
	return { ...createQueryHandlers(run), ...createMutationHandlers(run, emitUpdated) };
}
