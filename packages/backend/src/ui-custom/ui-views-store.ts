import { join } from "node:path";
import {
	assertNoForbiddenKeys,
	createSealedJsonLayer,
	HISTORY_FILE_RE,
	type SealedJsonLayerHandle,
	scanHarnessText,
	type UiOverrideScope,
	type UiSpecMountSlot,
	type UiSpecV1,
	type UiViewExportResult,
	type UiViewGetResult,
	type UiViewImportPreviewResult,
	type UiViewRecord,
	type UiViewsHistoryEntry,
	type UiViewsListResult,
	type UiViewsStatus,
} from "@gyoungwe/drone-contracts";
import { autoFixUiSpec, exportUiViewBundle, previewUiViewImport } from "./ui-spec-autofix";
import { MAX_UI_VIEWS_PER_SCOPE, validateUiSpecV1 } from "./ui-spec-schema";
import { resolveUiStoreContext, sanitizeUiTamperReason, type UiStoreContextOptions } from "./ui-store-paths";
import { cloneBuiltinUiViewTemplates, getBuiltinUiViewTemplate } from "./ui-view-templates";

interface UiViewsCollectionV1 {
	readonly schemaVersion: 1;
	readonly views: readonly UiSpecV1[];
}

export type UiViewsStoreOptions = UiStoreContextOptions;

export interface UiViewsStore {
	list(mount?: UiSpecMountSlot): UiViewsListResult;
	get(id: string, includeBuiltin?: boolean): UiViewGetResult;
	save(scope: UiOverrideScope, rawSpec: unknown, summary?: string): UiViewsListResult;
	delete(scope: UiOverrideScope, id: string, summary?: string): UiViewsListResult;
	rollback(scope: UiOverrideScope, snapshotId: string): UiViewsListResult;
	exportBundle(id: string): UiViewExportResult;
	previewImport(raw: unknown): UiViewImportPreviewResult;
	applyImport(
		scope: UiOverrideScope,
		raw: unknown,
		options?: { readonly expectedHash?: string; readonly summary?: string },
	): UiViewsListResult;
}

const emptyCollection = (): UiViewsCollectionV1 => ({ schemaVersion: 1, views: [] });

function validateCollection(raw: unknown): UiViewsCollectionV1 {
	assertNoForbiddenKeys(raw, "uiViews");
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid UI views collection");
	const rec = raw as { schemaVersion?: unknown; views?: unknown };
	if (rec.schemaVersion !== 1 || !Array.isArray(rec.views)) throw new Error("Invalid UI views collection");
	if (rec.views.length > MAX_UI_VIEWS_PER_SCOPE) {
		throw new Error(`Too many custom UI views (max ${MAX_UI_VIEWS_PER_SCOPE})`);
	}
	const seen = new Set<string>();
	const views: UiSpecV1[] = [];
	for (const item of rec.views) {
		const spec = validateUiSpecV1(item);
		const foldKey = spec.id.toLowerCase();
		if (seen.has(foldKey)) throw new Error(`Duplicate UI view id: ${spec.id}`);
		seen.add(foldKey);
		views.push(spec);
	}
	return { schemaVersion: 1, views };
}

function createViewsLayer(root: string, scope: UiOverrideScope): SealedJsonLayerHandle<UiViewsCollectionV1> {
	const isProject = scope === "project";
	const dir = isProject ? join(root, ".pi") : join(root, "drone", "ui-overrides", "views");
	return createSealedJsonLayer<UiViewsCollectionV1>({
		paths: {
			dir,
			file: join(dir, isProject ? "drone-ui-views.json" : "views.json"),
			sealFile: join(dir, isProject ? ".drone-ui-views.seal.json" : ".seal.json"),
			historyDir: join(dir, isProject ? ".drone-ui-views.history" : ".history"),
			parentDirs: isProject ? [] : [join(root, "drone"), join(root, "drone", "ui-overrides")],
		},
		label: "UI views",
		validate: validateCollection,
		emptyValue: emptyCollection,
	});
}

function collectHistory(
	globalLayer: SealedJsonLayerHandle<UiViewsCollectionV1>,
	projectLayer: SealedJsonLayerHandle<UiViewsCollectionV1> | undefined,
): UiViewsHistoryEntry[] {
	const entries: UiViewsHistoryEntry[] = [];
	for (const [scope, layer] of [
		["global", globalLayer],
		["project", projectLayer],
	] as const) {
		if (!layer) continue;
		try {
			entries.push(...layer.list(scope).entries);
		} catch {
			// Skip unreadable history directory without exposing paths.
		}
	}
	return entries;
}

function loadState(
	globalLayer: SealedJsonLayerHandle<UiViewsCollectionV1>,
	projectLayer: SealedJsonLayerHandle<UiViewsCollectionV1> | undefined,
	projectCwd: string | null,
	safeMode: boolean,
	mount?: UiSpecMountSlot,
): UiViewsListResult {
	const gLoad = globalLayer.load();
	const pLoad = projectLayer?.load();
	const history = collectHistory(globalLayer, projectLayer);
	const tamperReasons: string[] = [];
	if (gLoad.status === "tampered") {
		tamperReasons.push(
			`global: ${sanitizeUiTamperReason(gLoad.reason, "Tampered or unreadable view store")}`,
		);
	}
	if (pLoad?.status === "tampered") {
		tamperReasons.push(
			`project: ${sanitizeUiTamperReason(pLoad.reason, "Tampered or unreadable view store")}`,
		);
	}
	const tamperReason = tamperReasons.length > 0 ? tamperReasons.join("; ") : undefined;
	const templates = mount
		? cloneBuiltinUiViewTemplates().filter((t) => t.mounts.includes(mount))
		: cloneBuiltinUiViewTemplates();
	const base = { templates, history, projectTrusted: Boolean(projectLayer), projectCwd };

	if (safeMode || tamperReason) {
		return {
			...base,
			views: [],
			status: safeMode ? "safe_mode" : "tampered",
			...(tamperReason ? { tamperReason } : {}),
			safeMode,
		};
	}

	const byId = new Map<string, UiViewRecord>();
	for (const spec of gLoad.status === "ok" ? gLoad.value.views : []) {
		byId.set(spec.id.toLowerCase(), { spec, scope: "global", builtin: false });
	}
	for (const spec of pLoad?.status === "ok" ? pLoad.value.views : []) {
		byId.set(spec.id.toLowerCase(), { spec, scope: "project", builtin: false });
	}
	const allViews = [...byId.values()];
	const views = mount ? allViews.filter((v) => v.spec.mounts.includes(mount)) : allViews;
	const status: UiViewsStatus = allViews.length > 0 ? "ok" : "default";
	return { ...base, views, status, safeMode: false };
}

function writeViewSpec(
	layer: SealedJsonLayerHandle<UiViewsCollectionV1>,
	rawSpec: unknown,
	summary?: string,
): void {
	const spec = autoFixUiSpec(rawSpec).spec;
	const finalSummary = summary?.trim() || `Save view ${spec.id}`;
	if (finalSummary.length > 500) throw new Error("Invalid UI views history summary");
	scanHarnessText(finalSummary, "uiViews.summary");
	const loaded = layer.load();
	if (loaded.status === "tampered") {
		throw new Error("Refusing to write over tampered UI views store; rollback first");
	}
	const existing = loaded.status === "ok" ? loaded.value.views : [];
	const next = [...existing.filter((v) => v.id.toLowerCase() !== spec.id.toLowerCase()), spec];
	if (next.length > MAX_UI_VIEWS_PER_SCOPE) {
		throw new Error(`Too many custom UI views (max ${MAX_UI_VIEWS_PER_SCOPE})`);
	}
	layer.write({ schemaVersion: 1, views: next }, finalSummary);
}

function deleteViewSpec(
	layer: SealedJsonLayerHandle<UiViewsCollectionV1>,
	id: string,
	summary?: string,
): void {
	const loaded = layer.load();
	if (loaded.status === "tampered") throw new Error("Refusing to delete from tampered UI views store");
	const existing = loaded.status === "ok" ? loaded.value.views : [];
	const targetKey = id.toLowerCase();
	const next = existing.filter((v) => v.id.toLowerCase() !== targetKey);
	if (next.length === existing.length) throw new Error(`UI view not found: ${id}`);
	const finalSummary = summary?.trim() || `Delete view ${id}`;
	scanHarnessText(finalSummary, "uiViews.summary");
	layer.write({ schemaVersion: 1, views: next }, finalSummary);
}

function findViewInSnapshot(snap: UiViewsListResult, id: string, includeBuiltin: boolean): UiViewGetResult {
	if (snap.safeMode) return { view: null, safeMode: true, status: "safe_mode" };
	const targetKey = id.toLowerCase();
	const custom = snap.views.find((item) => item.spec.id.toLowerCase() === targetKey);
	if (custom) return { view: custom, safeMode: false, status: snap.status };
	const tpl = includeBuiltin ? getBuiltinUiViewTemplate(targetKey) : null;
	return {
		view: tpl ? { spec: tpl, scope: "builtin", builtin: true } : null,
		safeMode: false,
		status: snap.status,
	};
}

export function createUiViewsStore(agentDir: string, options: UiViewsStoreOptions = {}): UiViewsStore {
	const ctx = resolveUiStoreContext(agentDir, options);
	const globalLayer = createViewsLayer(ctx.resolvedAgentDir, "global");
	const requireProjectLayer = (): SealedJsonLayerHandle<UiViewsCollectionV1> => {
		if (!ctx.projectCwd || !ctx.isProjectTrusted()) throw new Error("PROJECT_UNTRUSTED");
		return createViewsLayer(ctx.projectCwd, "project");
	};
	const targetLayer = (scope: UiOverrideScope): SealedJsonLayerHandle<UiViewsCollectionV1> => {
		if (scope === "global") return globalLayer;
		if (scope === "project") return requireProjectLayer();
		throw new Error(`Invalid UI views scope: ${String(scope)}`);
	};
	const list = (mount?: UiSpecMountSlot) =>
		loadState(
			globalLayer,
			ctx.isProjectTrusted() ? requireProjectLayer() : undefined,
			ctx.projectCwd,
			ctx.isSafeMode(),
			mount,
		);
	const get = (id: string, includeBuiltin = true): UiViewGetResult =>
		findViewInSnapshot(list(), id, includeBuiltin);
	const save = (scope: UiOverrideScope, rawSpec: unknown, summary?: string) => {
		writeViewSpec(targetLayer(scope), rawSpec, summary);
		return list();
	};
	const remove = (scope: UiOverrideScope, id: string, summary?: string) => {
		deleteViewSpec(targetLayer(scope), id, summary);
		return list();
	};
	const rollback = (scope: UiOverrideScope, snapshotId: string) => {
		if (!HISTORY_FILE_RE.test(snapshotId)) throw new Error("Invalid UI views snapshot id");
		const layer = targetLayer(scope);
		layer.write(layer.snapshot(snapshotId).value, `Rollback ${snapshotId}`);
		return list();
	};
	const exportBundle = (id: string) => {
		const found = get(id, true);
		if (!found.view) throw new Error(`UI view not found: ${id}`);
		return exportUiViewBundle(found.view.spec, { cwd: ctx.projectCwd ?? undefined });
	};
	const applyImport = (
		scope: UiOverrideScope,
		raw: unknown,
		opts?: { readonly expectedHash?: string; readonly summary?: string },
	) => {
		const preview = previewUiViewImport(raw);
		if (opts?.expectedHash !== undefined && opts.expectedHash !== preview.previewHash) {
			throw new Error("Import previewHash mismatch; re-preview before applying");
		}
		return save(scope, preview.spec, opts?.summary?.trim() || `Import view ${preview.spec.id}`);
	};
	return {
		list,
		get,
		save,
		delete: remove,
		rollback,
		exportBundle,
		previewImport: previewUiViewImport,
		applyImport,
	};
}
