import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type * as Proto from "@gyoungwe/drone-contracts/nsh-protocol";
import { NshHostError } from "../nsh-host/types";
import { getSciencePack } from "../plugins";
import { ArtifactAccessRegistry } from "./artifact-access";
import { type ExternalSidecarRegistration, ExternalSidecarRunner } from "./external-runner";
import {
	buildSidecarThemeTokens,
	type SidecarThemePreset,
	type StructuredReviewPayload,
} from "./preload-bridge";
import { SidecarSecurityProxy } from "./security-proxy";
import { type BootstrapTicketPayload, generateOpaqueInstanceId } from "./session-ticket";
import * as viewers from "./viewers";
import { exportDatasetToDisk, toSidecarExportActionResult } from "./viewers/dataset-export-disk";
import { dispatchCitationsProxyMutate, saveUploadedReferencePdf } from "./viewers/viewer-citations-ui";
import { inspectDatasetProvenance } from "./viewers/viewer-dataset-ui";

export {
	buildExternalSidecarEnv,
	type ExternalSidecarEnvSpec,
	type ExternalSidecarRegistration,
	type ExternalSidecarServerInfo,
	readAndValidateExternalServerInfo,
	validateExternalSidecarEntrypoint,
} from "./external-runner";

interface ManagedSidecarInstance extends viewers.ViewerScope {
	readonly panelKey: string;
	readonly dataDir: string;
	readonly artifactRegistry: ArtifactAccessRegistry;
	readonly proxy: SidecarSecurityProxy;
	readonly externalRunner?: ExternalSidecarRunner;
	readonly citations?: viewers.CitationsViewerEngine;
	readonly dataset?: viewers.CuratedDatasetViewerEngine;
	readonly reviewMessages: StructuredReviewPayload[];
	state: Proto.PluginSidecarState;
	error?: string;
}
export interface SidecarSupervisorOptions {
	readonly baseDataDir: string;
	readonly themePreset?: SidecarThemePreset;
	readonly externalSidecars?: readonly ExternalSidecarRegistration[];
	readonly getAllowedExportRoots?: () => readonly string[];
	readonly onReviewMessage?: (id: string, p: StructuredReviewPayload, sc?: viewers.ViewerScope) => void;
	readonly onStatusChanged?: (status: Proto.PluginsSidecarStatusDto) => void;
}
type MutCtx = {
	citations?: viewers.CitationsViewerEngine;
	dataset?: viewers.CuratedDatasetViewerEngine;
	artifactRegistry: ArtifactAccessRegistry;
	projectCwd?: string;
};

export function resolveSidecarOwnerPluginKey(pluginKey: string, viewId: Proto.PluginViewerKind): string {
	return viewId === "citations" ? "builtin:literature" : viewId === "dataset" ? "builtin:compute" : pluginKey;
}
const scopeKey = (i: {
	pluginKey: string;
	viewId: Proto.PluginViewerKind;
	projectCwd?: string;
	sessionId?: string;
}) => JSON.stringify([i.pluginKey, i.viewId, i.projectCwd ?? "", i.sessionId ?? ""]);

export class SidecarSupervisor {
	private readonly options: SidecarSupervisorOptions;
	private readonly instances = new Map<string, ManagedSidecarInstance>();
	private readonly byScope = new Map<string, string>();
	private readonly pendingOpens = new Map<string, Promise<ManagedSidecarInstance>>();
	private readonly externalRegistry = new Map<string, ExternalSidecarRegistration>();

	constructor(options: SidecarSupervisorOptions) {
		this.options = options;
		for (const reg of options.externalSidecars ?? []) this.externalRegistry.set(reg.viewId, reg);
	}
	registerExternalSidecar(reg: ExternalSidecarRegistration): void {
		this.externalRegistry.set(reg.viewId, reg);
	}
	unregisterExternalSidecar(viewId: Proto.PluginViewerKind): void {
		this.externalRegistry.delete(viewId);
	}
	private toStatusDto(inst: ManagedSidecarInstance): Proto.PluginsSidecarStatusDto {
		const { instanceId, pluginKey, viewId, panelKey, state, sessionId, error } = inst;
		return {
			instanceId,
			pluginKey,
			viewId,
			panelKey,
			state,
			...(sessionId ? { sessionId } : {}),
			...(inst.proxy.isListening ? { url: inst.proxy.bootstrapUrl } : {}),
			...(error ? { error } : {}),
		};
	}
	private requireRunning(id: string): ManagedSidecarInstance {
		const inst = this.instances.get(id);
		if (inst?.state !== "running") throw new NshHostError("NOT_FOUND", `Running sidecar not found: ${id}`);
		return inst;
	}

	async open(input: Proto.PluginsOpenSidecarInput): Promise<Proto.PluginsSidecarStatusDto> {
		if (!input.pluginKey?.trim() || !input.viewId?.trim()) {
			throw new NshHostError("INVALID_ARGS", "pluginKey and viewId are required");
		}
		const isBuiltin = input.viewId === "citations" || input.viewId === "dataset";
		const extReg = isBuiltin ? undefined : this.externalRegistry.get(input.viewId);
		if (!isBuiltin && !extReg)
			throw new NshHostError("UNSUPPORTED_VIEW", `Unsupported sidecar viewId: ${input.viewId}`);
		const ownerKey = extReg
			? extReg.pluginKey
			: resolveSidecarOwnerPluginKey(input.pluginKey.trim(), input.viewId);
		const theme = buildSidecarThemeTokens(input.themeMode ?? this.options.themePreset ?? "warm-alabaster");
		const key = scopeKey({
			pluginKey: ownerKey,
			viewId: input.viewId,
			projectCwd: input.cwd,
			sessionId: input.sessionId,
		});
		const existing = this.instances.get(this.byScope.get(key) ?? "");
		if (existing?.state === "running") {
			if (input.themeMode) existing.proxy.updateTheme(theme);
			return this.toStatusDto(existing);
		}
		const inFlight = this.pendingOpens.get(key);
		if (inFlight) {
			const shared = await inFlight;
			if (input.themeMode) shared.proxy.updateTheme(theme);
			return this.toStatusDto(shared);
		}
		const opening = this.createManagedInstance(ownerKey, input, theme, extReg);
		this.pendingOpens.set(key, opening);
		try {
			const managed = await opening;
			this.instances.set(managed.instanceId, managed);
			this.byScope.set(key, managed.instanceId);
			const dto = this.toStatusDto(managed);
			this.options.onStatusChanged?.(dto);
			return dto;
		} finally {
			if (this.pendingOpens.get(key) === opening) this.pendingOpens.delete(key);
		}
	}

	private async createManagedInstance(
		ownerPluginKey: string,
		input: Proto.PluginsOpenSidecarInput,
		theme: ReturnType<typeof buildSidecarThemeTokens>,
		extReg?: ExternalSidecarRegistration,
	): Promise<ManagedSidecarInstance> {
		const instanceId = generateOpaqueInstanceId();
		const dataDir = join(this.options.baseDataDir, instanceId);
		await mkdir(dataDir, { recursive: true, mode: 0o700 });
		const scope: viewers.ViewerScope = {
			instanceId,
			pluginKey: ownerPluginKey,
			viewId: input.viewId,
			...(input.cwd ? { projectCwd: input.cwd } : {}),
			...(input.sessionId ? { sessionId: input.sessionId } : {}),
		};
		const artifactRegistry = new ArtifactAccessRegistry();
		const reviewMessages: StructuredReviewPayload[] = [];
		const citations =
			!extReg && input.viewId === "citations" ? new viewers.CitationsViewerEngine(scope) : undefined;
		const dataset =
			!extReg && input.viewId === "dataset" ? new viewers.CuratedDatasetViewerEngine(scope) : undefined;
		const externalRunner = extReg
			? new ExternalSidecarRunner({
					registration: extReg,
					dataDir,
					conversationId: input.sessionId ?? instanceId,
				})
			: undefined;
		try {
			const externalUpstream = externalRunner ? await externalRunner.start() : undefined;
			const mutCtx: MutCtx = { citations, dataset, artifactRegistry, projectCwd: input.cwd };
			const proxy = new SidecarSecurityProxy({
				instanceId,
				viewId: input.viewId,
				projectCwd: input.cwd,
				theme,
				externalUpstream,
				artifactRegistry,
				getState: () => (citations ? citations.getState() : dataset?.getState()),
				onExportCsv: dataset ? () => dataset.exportCsv() : undefined,
				onExportXlsx: dataset ? () => dataset.exportXlsx() : undefined,
				onUploadReferencePdf: citations
					? (p) => saveUploadedReferencePdf(citations, artifactRegistry, input.cwd, p)
					: undefined,
				onReviewMessage: (p) => {
					reviewMessages.push(p);
					this.options.onReviewMessage?.(instanceId, p, scope);
				},
				onMutate: (p) => this.handleProxyMutate(mutCtx, p),
				subscribeEvents: (l) =>
					citations ? citations.subscribe(l) : dataset ? dataset.subscribe(l) : () => undefined,
			});
			await proxy.start();
			const extra = {
				...(externalRunner && { externalRunner }),
				...(citations && { citations }),
				...(dataset && { dataset }),
			};
			return {
				...scope,
				panelKey: `sidecar:${instanceId}`,
				dataDir,
				artifactRegistry,
				proxy,
				...extra,
				reviewMessages,
				state: "running",
			};
		} catch (err) {
			await externalRunner?.stop(300);
			await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
			throw err;
		}
	}

	private handleProxyMutate(ctx: MutCtx, p: Readonly<Record<string, unknown>>): Promise<unknown> | unknown {
		const act = typeof p.action === "string" ? p.action : "";
		if (ctx.citations)
			return dispatchCitationsProxyMutate(ctx.citations, ctx.artifactRegistry, ctx.projectCwd, p);
		if (ctx.dataset) {
			if (act === "set_view") return ctx.dataset.setView(p);
			if (act === "inspect_provenance")
				return inspectDatasetProvenance(ctx.dataset, ctx.artifactRegistry, ctx.projectCwd, p);
			if (act === "update_run") {
				const res = viewers.dispatchDatasetMcpTool(ctx.dataset, "update_run", p);
				if (!res.ok)
					throw Object.assign(new Error(res.error ?? "update_run failed"), { code: res.errorCode });
				return res.structuredContent;
			}
		}
		throw new NshHostError("INVALID_ARGS", `Unsupported mutate action: ${act}`);
	}

	issueBootstrapTicket(instanceId: string, ttlMs?: number): BootstrapTicketPayload {
		return this.requireRunning(instanceId).proxy.issueBootstrapTicket(ttlMs);
	}
	getReviewMessages(instanceId: string): readonly StructuredReviewPayload[] {
		return this.instances.get(instanceId)?.reviewMessages ?? [];
	}

	async stop(input: Proto.PluginsStopSidecarInput): Promise<readonly Proto.PluginsSidecarStatusDto[]> {
		const targets = [...this.instances.values()].filter((i) =>
			input.instanceId
				? i.instanceId === input.instanceId
				: (!input.pluginKey || i.pluginKey === input.pluginKey) &&
					(!input.viewId || i.viewId === input.viewId) &&
					Boolean(input.pluginKey || input.viewId),
		);
		const stopped: Proto.PluginsSidecarStatusDto[] = [];
		for (const inst of targets) {
			await inst.proxy.stop();
			await inst.externalRunner?.stop();
			inst.artifactRegistry.clear();
			inst.state = "stopped";
			this.instances.delete(inst.instanceId);
			if (this.byScope.get(scopeKey(inst)) === inst.instanceId) this.byScope.delete(scopeKey(inst));
			await rm(inst.dataDir, { recursive: true, force: true }).catch(() => undefined);
			const dto = this.toStatusDto(inst);
			stopped.push(dto);
			this.options.onStatusChanged?.(dto);
		}
		return stopped;
	}

	status(filter?: Proto.PluginsStopSidecarInput): readonly Proto.PluginsSidecarStatusDto[] {
		return [...this.instances.values()]
			.filter(
				(i) =>
					(!filter?.instanceId || i.instanceId === filter.instanceId) &&
					(!filter?.pluginKey || i.pluginKey === filter.pluginKey) &&
					(!filter?.viewId || i.viewId === filter.viewId),
			)
			.map((i) => this.toStatusDto(i));
	}

	async exportDataset(
		input: Proto.PluginsExportSidecarDatasetInput,
	): Promise<Proto.PluginsExportSidecarDatasetResult> {
		if (input.format !== "xlsx" && input.format !== "csv")
			throw new NshHostError("INVALID_ARGS", `Unsupported export format: ${String(input.format)}`);
		const inst = this.requireRunning(input.instanceId);
		if (!inst.dataset)
			throw new NshHostError("INVALID_ARGS", `Sidecar instance is not a dataset viewer: ${input.instanceId}`);
		const res = await exportDatasetToDisk({
			dataset: inst.dataset,
			projectCwd: inst.projectCwd,
			allowedRoots: this.options.getAllowedExportRoots?.(),
			format: input.format,
			filename: input.filename,
			outputPath: input.outputPath,
		});
		const { revision, format, savedPath, filename, bytes, truncated, truncationNote } = res;
		return {
			ok: true,
			revision,
			format,
			savedPath,
			filename,
			bytes,
			truncated,
			...(truncationNote ? { truncationNote } : {}),
		};
	}

	async action(input: Proto.PluginsSidecarActionInput): Promise<Proto.PluginsSidecarActionResult> {
		const inst = this.requireRunning(input.instanceId);
		const p = input.payload ?? {};
		if (input.action === "issue_ticket") return { ok: true, data: inst.proxy.issueBootstrapTicket() };
		if (input.action === "register_artifact") {
			if (!inst.projectCwd) return { ok: false, error: "Sidecar instance has no projectCwd" };
			const meta = await inst.artifactRegistry.registerFile({
				projectCwd: inst.projectCwd,
				filePath: typeof p.filePath === "string" ? p.filePath : "",
				mimeType: typeof p.mimeType === "string" ? p.mimeType : undefined,
				label: typeof p.label === "string" ? p.label : undefined,
			});
			return {
				ok: true,
				data: { artifactId: meta.artifactId, filename: meta.filename, mimeType: meta.mimeType },
			};
		}
		if (inst.citations && input.action === "send_review") {
			const review = inst.citations.buildReviewPayload(typeof p.claimId === "string" ? p.claimId : undefined);
			if (!review) return { ok: false, error: "Claim not found" };
			inst.reviewMessages.push(review);
			this.options.onReviewMessage?.(inst.instanceId, review, inst);
			return { ok: true, revision: inst.citations.getState().revision, data: review };
		}
		if (inst.dataset && (input.action === "export_csv" || input.action === "export_xlsx")) {
			return toSidecarExportActionResult(
				await exportDatasetToDisk({
					dataset: inst.dataset,
					projectCwd: inst.projectCwd,
					allowedRoots: this.options.getAllowedExportRoots?.(),
					format: input.action === "export_csv" ? "csv" : "xlsx",
					filename: typeof p.filename === "string" ? p.filename : undefined,
					outputPath: typeof p.outputPath === "string" ? p.outputPath : undefined,
				}),
			);
		}
		const dsP = input.expectedRevision !== undefined ? { ...p, expectedRevision: input.expectedRevision } : p;
		const caller = {
			...(inst.projectCwd && { projectCwd: inst.projectCwd }),
			...(inst.sessionId && { sessionId: inst.sessionId }),
		};
		const res = inst.citations
			? viewers.dispatchCitationsMcpTool(inst.citations, input.action, p, caller)
			: inst.dataset
				? viewers.dispatchDatasetMcpTool(inst.dataset, input.action, dsP, caller)
				: null;
		if (!res) return { ok: false, error: `Unsupported action: ${input.action}` };
		if (res.ok && ["load_audit", "open_run", "update_run"].includes(input.action))
			this.options.onStatusChanged?.(this.toStatusDto(inst));
		const revision = inst.citations
			? inst.citations.getState().revision
			: inst.dataset?.getProgress().revision;
		return { ok: res.ok, revision, ...(res.ok ? { data: res.structuredContent } : { error: res.error }) };
	}

	resolveViewsForPlugin(pluginKey: string, cwd?: string): readonly Proto.PluginUiViewDto[] {
		const pack = getSciencePack(pluginKey);
		const builtin = (pack?.views ?? []).map((v) => ({
			id: v.id,
			name: v.name,
			owner: v.ownerPluginKey,
			match: pack?.pluginKey,
		}));
		const extra = [...this.externalRegistry.values()]
			.filter((r) => r.pluginKey === pluginKey && !builtin.some((v) => v.id === r.viewId))
			.map((r) => ({ id: r.viewId, name: r.name ?? r.viewId, owner: r.pluginKey, match: r.pluginKey }));
		return [...builtin, ...extra].map((v) => {
			const run = [...this.instances.values()].find(
				(i) =>
					(i.pluginKey === v.owner || i.pluginKey === v.match) &&
					i.viewId === v.id &&
					(cwd === undefined || i.projectCwd === cwd),
			);
			return {
				id: v.id,
				name: v.name,
				ownerPluginKey: v.owner,
				state: run?.state ?? "idle",
				compatible: true,
				...(run ? { panelKey: run.panelKey } : {}),
			};
		});
	}

	async disposeAll(): Promise<void> {
		for (const instanceId of [...this.instances.keys()]) await this.stop({ instanceId });
	}
}
