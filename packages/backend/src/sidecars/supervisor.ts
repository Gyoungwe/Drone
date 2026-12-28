import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
	PluginSidecarState,
	PluginsOpenSidecarInput,
	PluginsSidecarActionInput,
	PluginsSidecarActionResult,
	PluginsSidecarStatusDto,
	PluginsStopSidecarInput,
	PluginUiViewDto,
	PluginViewerKind,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import {
	assertNoSymlinkAncestors,
	assertNotProtectedDir,
	isWithinDirectory,
} from "../nsh-host/handlers/settings-guards";
import { NshHostError } from "../nsh-host/types";
import { getSciencePack } from "../plugins";
import { ArtifactAccessRegistry } from "./artifact-access";
import {
	buildSidecarThemeTokens,
	type SidecarThemePreset,
	type StructuredReviewPayload,
} from "./preload-bridge";
import { SidecarSecurityProxy } from "./security-proxy";
import { type BootstrapTicketPayload, generateOpaqueInstanceId, timingSafeEqualUtf8 } from "./session-ticket";
import {
	CitationsViewerEngine,
	CuratedDatasetViewerEngine,
	dispatchCitationsMcpTool,
	dispatchDatasetMcpTool,
	type ViewerScope,
} from "./viewers";

export interface ExternalSidecarServerInfo {
	readonly host: "127.0.0.1";
	readonly port: number;
	readonly pid: number;
	readonly token: string;
}
export interface ExternalSidecarEnvSpec {
	readonly PLUGIN_DATA: string;
	readonly ANTIGRAVITY_SIDECAR_WEB_PORT: string;
	readonly ANTIGRAVITY_SIDECAR_UI_TOKEN: string;
	readonly ANTIGRAVITY_CONVERSATION_ID: string;
}
interface ManagedSidecarInstance extends ViewerScope {
	readonly panelKey: string;
	readonly dataDir: string;
	readonly artifactRegistry: ArtifactAccessRegistry;
	readonly proxy: SidecarSecurityProxy;
	readonly citations?: CitationsViewerEngine;
	readonly dataset?: CuratedDatasetViewerEngine;
	readonly reviewMessages: StructuredReviewPayload[];
	state: PluginSidecarState;
	error?: string;
}
export interface SidecarSupervisorOptions {
	readonly baseDataDir: string;
	readonly themePreset?: SidecarThemePreset;
	readonly onReviewMessage?: (
		instanceId: string,
		payload: StructuredReviewPayload,
		scope?: ViewerScope,
	) => void;
	readonly onStatusChanged?: (status: PluginsSidecarStatusDto) => void;
}

export function resolveSidecarOwnerPluginKey(pluginKey: string, viewId: PluginViewerKind): string {
	if (viewId === "citations") return "builtin:literature";
	if (viewId === "dataset") return "builtin:compute";
	return pluginKey;
}

const scopeKey = (i: {
	pluginKey: string;
	viewId: PluginViewerKind;
	projectCwd?: string;
	sessionId?: string;
}) => JSON.stringify([i.pluginKey, i.viewId, i.projectCwd ?? "", i.sessionId ?? ""]);

export async function validateExternalSidecarEntrypoint(pkgRoot: string, relEntry: string): Promise<string> {
	const resolvedRoot = resolve(pkgRoot);
	await assertNoSymlinkAncestors(resolvedRoot);
	const canonicalRoot = await realpath(resolvedRoot);
	assertNotProtectedDir(canonicalRoot);
	const candidate = resolve(canonicalRoot, relEntry);
	await assertNoSymlinkAncestors(candidate);
	const info = await lstat(candidate).catch(() => null);
	if (!info?.isFile() || info.isSymbolicLink())
		throw new NshHostError("INVALID_PATH", "Sidecar entrypoint must be a file");
	const canonicalEntry = await realpath(candidate);
	if (!isWithinDirectory(canonicalEntry, canonicalRoot))
		throw new NshHostError("FORBIDDEN", "Sidecar entrypoint escapes root");
	return canonicalEntry;
}

export const buildExternalSidecarEnv = (opts: {
	dataDir: string;
	conversationId: string;
	port?: number;
}): ExternalSidecarEnvSpec => ({
	PLUGIN_DATA: opts.dataDir,
	ANTIGRAVITY_SIDECAR_WEB_PORT: String(opts.port ?? 0),
	ANTIGRAVITY_SIDECAR_UI_TOKEN: randomBytes(32).toString("hex"),
	ANTIGRAVITY_CONVERSATION_ID: opts.conversationId,
});

export async function readAndValidateExternalServerInfo(
	infoPath: string,
	expectedToken: string,
): Promise<ExternalSidecarServerInfo> {
	await assertNoSymlinkAncestors(infoPath);
	const raw: unknown = JSON.parse(await readFile(infoPath, "utf8"));
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new NshHostError("SECURITY_ERROR", "External sidecar server_info is invalid");
	}
	const p = raw as Record<string, unknown>;
	const port = typeof p.port === "number" ? p.port : 0;
	const pid = typeof p.pid === "number" ? p.pid : 0;
	const token = typeof p.token === "string" ? p.token : "";
	const validPort = Number.isInteger(port) && port >= 1024 && port <= 65535;
	if (
		p.host !== "127.0.0.1" ||
		!validPort ||
		!Number.isInteger(pid) ||
		pid <= 0 ||
		!timingSafeEqualUtf8(token, expectedToken)
	) {
		throw new NshHostError("SECURITY_ERROR", "External sidecar server_info is invalid");
	}
	return { host: "127.0.0.1", port, pid, token };
}

export class SidecarSupervisor {
	private readonly options: SidecarSupervisorOptions;
	private readonly instances = new Map<string, ManagedSidecarInstance>();
	private readonly byScope = new Map<string, string>();
	constructor(options: SidecarSupervisorOptions) {
		this.options = options;
	}
	private toStatusDto(inst: ManagedSidecarInstance): PluginsSidecarStatusDto {
		return {
			instanceId: inst.instanceId,
			pluginKey: inst.pluginKey,
			viewId: inst.viewId,
			panelKey: inst.panelKey,
			...(inst.sessionId ? { sessionId: inst.sessionId } : {}),
			state: inst.state,
			...(inst.proxy.isListening ? { url: inst.proxy.bootstrapUrl } : {}),
			...(inst.error ? { error: inst.error } : {}),
		};
	}
	private requireRunning(id: string): ManagedSidecarInstance {
		const inst = this.instances.get(id);
		if (inst?.state !== "running") throw new NshHostError("NOT_FOUND", `Running sidecar not found: ${id}`);
		return inst;
	}

	async open(input: PluginsOpenSidecarInput): Promise<PluginsSidecarStatusDto> {
		if (!input.pluginKey?.trim() || !input.viewId?.trim()) {
			throw new NshHostError("INVALID_ARGS", "pluginKey and viewId are required");
		}
		if (input.viewId !== "citations" && input.viewId !== "dataset") {
			throw new NshHostError("UNSUPPORTED_VIEW", `Unsupported sidecar viewId: ${input.viewId}`);
		}
		const ownerPluginKey = resolveSidecarOwnerPluginKey(input.pluginKey.trim(), input.viewId);
		const themeTokens = buildSidecarThemeTokens(
			input.themeMode ?? this.options.themePreset ?? "warm-alabaster",
		);
		const key = scopeKey({
			pluginKey: ownerPluginKey,
			viewId: input.viewId,
			projectCwd: input.cwd,
			sessionId: input.sessionId,
		});
		const existing = this.instances.get(this.byScope.get(key) ?? "");
		if (existing?.state === "running") {
			if (input.themeMode) existing.proxy.updateTheme(themeTokens);
			return this.toStatusDto(existing);
		}
		const managed = await this.createManagedInstance(ownerPluginKey, input, themeTokens);
		this.instances.set(managed.instanceId, managed);
		this.byScope.set(key, managed.instanceId);
		const dto = this.toStatusDto(managed);
		this.options.onStatusChanged?.(dto);
		return dto;
	}

	private async createManagedInstance(
		ownerPluginKey: string,
		input: PluginsOpenSidecarInput,
		themeTokens: ReturnType<typeof buildSidecarThemeTokens>,
	): Promise<ManagedSidecarInstance> {
		const instanceId = generateOpaqueInstanceId();
		const dataDir = join(this.options.baseDataDir, instanceId);
		await mkdir(dataDir, { recursive: true, mode: 0o700 });
		const scope: ViewerScope = {
			instanceId,
			pluginKey: ownerPluginKey,
			viewId: input.viewId,
			...(input.cwd ? { projectCwd: input.cwd } : {}),
			...(input.sessionId ? { sessionId: input.sessionId } : {}),
		};
		const citations = input.viewId === "citations" ? new CitationsViewerEngine(scope) : undefined;
		const dataset = input.viewId === "dataset" ? new CuratedDatasetViewerEngine(scope) : undefined;
		const artifactRegistry = new ArtifactAccessRegistry();
		const reviewMessages: StructuredReviewPayload[] = [];
		const proxy = new SidecarSecurityProxy({
			instanceId,
			viewId: input.viewId,
			projectCwd: input.cwd,
			theme: themeTokens,
			artifactRegistry,
			getState: () => (citations ? citations.getState() : dataset?.getState()),
			onExportCsv: dataset ? () => dataset.exportCsv() : undefined,
			onReviewMessage: (p) => {
				reviewMessages.push(p);
				this.options.onReviewMessage?.(instanceId, p, scope);
			},
			onMutate: (p) => this.handleProxyMutate(citations, dataset, p),
			subscribeEvents: (l) =>
				citations ? citations.subscribe(l) : dataset ? dataset.subscribe(l) : () => undefined,
		});
		try {
			await proxy.start();
		} catch (err) {
			await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
			throw err;
		}
		return {
			...scope,
			panelKey: `sidecar:${instanceId}`,
			dataDir,
			artifactRegistry,
			proxy,
			...(citations ? { citations } : {}),
			...(dataset ? { dataset } : {}),
			reviewMessages,
			state: "running",
		};
	}

	private handleProxyMutate(
		citations: CitationsViewerEngine | undefined,
		dataset: CuratedDatasetViewerEngine | undefined,
		payload: Readonly<Record<string, unknown>>,
	): unknown {
		const act = typeof payload.action === "string" ? payload.action : "";
		if (citations && act === "set_filter") return citations.setFilter(payload);
		if (citations && act === "select_claim" && typeof payload.claimId === "string") {
			return citations.selectClaim(payload.claimId);
		}
		if (dataset && act === "set_view") return dataset.setView(payload);
		if (dataset && act === "update_run") {
			const res = dispatchDatasetMcpTool(dataset, "update_run", payload);
			if (!res.ok) throw Object.assign(new Error(res.error ?? "update_run failed"), { code: res.errorCode });
			return res.structuredContent;
		}
		throw new NshHostError("INVALID_ARGS", `Unsupported mutate action: ${act}`);
	}

	issueBootstrapTicket(instanceId: string, ttlMs?: number): BootstrapTicketPayload {
		return this.requireRunning(instanceId).proxy.issueBootstrapTicket(ttlMs);
	}
	getReviewMessages(instanceId: string): readonly StructuredReviewPayload[] {
		return this.instances.get(instanceId)?.reviewMessages ?? [];
	}

	async stop(input: PluginsStopSidecarInput): Promise<readonly PluginsSidecarStatusDto[]> {
		const targets = [...this.instances.values()].filter((i) =>
			input.instanceId
				? i.instanceId === input.instanceId
				: (!input.pluginKey || i.pluginKey === input.pluginKey) &&
					(!input.viewId || i.viewId === input.viewId) &&
					Boolean(input.pluginKey || input.viewId),
		);
		const stopped: PluginsSidecarStatusDto[] = [];
		for (const inst of targets) {
			await inst.proxy.stop();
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

	status(filter?: PluginsStopSidecarInput): readonly PluginsSidecarStatusDto[] {
		return [...this.instances.values()]
			.filter(
				(i) =>
					(!filter?.instanceId || i.instanceId === filter.instanceId) &&
					(!filter?.pluginKey || i.pluginKey === filter.pluginKey) &&
					(!filter?.viewId || i.viewId === filter.viewId),
			)
			.map((i) => this.toStatusDto(i));
	}

	async action(input: PluginsSidecarActionInput): Promise<PluginsSidecarActionResult> {
		const inst = this.requireRunning(input.instanceId);
		const payload = input.payload ?? {};
		if (input.action === "issue_ticket") return { ok: true, data: inst.proxy.issueBootstrapTicket() };
		if (input.action === "register_artifact") return this.registerInstanceArtifact(inst, payload);
		if (inst.citations && input.action === "send_review") {
			const cid = typeof payload.claimId === "string" ? payload.claimId : undefined;
			const review = inst.citations.buildReviewPayload(cid);
			if (!review) return { ok: false, error: "Claim not found" };
			inst.reviewMessages.push(review);
			this.options.onReviewMessage?.(inst.instanceId, review, inst);
			return { ok: true, revision: inst.citations.getState().revision, data: review };
		}
		if (inst.dataset && input.action === "export_csv") {
			return {
				ok: true,
				revision: inst.dataset.getProgress().revision,
				data: { csv: inst.dataset.exportCsv() },
			};
		}
		const dsPayload =
			input.expectedRevision !== undefined
				? { ...payload, expectedRevision: input.expectedRevision }
				: payload;
		const callerScope = {
			...(inst.projectCwd ? { projectCwd: inst.projectCwd } : {}),
			...(inst.sessionId ? { sessionId: inst.sessionId } : {}),
		};
		const res = inst.citations
			? dispatchCitationsMcpTool(inst.citations, input.action, payload, callerScope)
			: inst.dataset
				? dispatchDatasetMcpTool(inst.dataset, input.action, dsPayload, callerScope)
				: null;
		if (!res) return { ok: false, error: `Unsupported action: ${input.action}` };
		if (
			res.ok &&
			(input.action === "load_audit" || input.action === "open_run" || input.action === "update_run")
		) {
			this.options.onStatusChanged?.(this.toStatusDto(inst));
		}
		const rev = inst.citations ? inst.citations.getState().revision : inst.dataset?.getProgress().revision;
		return {
			ok: res.ok,
			revision: rev,
			...(res.ok ? { data: res.structuredContent } : { error: res.error }),
		};
	}

	private async registerInstanceArtifact(
		inst: ManagedSidecarInstance,
		payload: Readonly<Record<string, unknown>>,
	): Promise<PluginsSidecarActionResult> {
		if (!inst.projectCwd) return { ok: false, error: "Sidecar instance has no projectCwd" };
		const meta = await inst.artifactRegistry.registerFile({
			projectCwd: inst.projectCwd,
			filePath: typeof payload.filePath === "string" ? payload.filePath : "",
			mimeType: typeof payload.mimeType === "string" ? payload.mimeType : undefined,
			label: typeof payload.label === "string" ? payload.label : undefined,
		});
		return {
			ok: true,
			data: { artifactId: meta.artifactId, filename: meta.filename, mimeType: meta.mimeType },
		};
	}

	resolveViewsForPlugin(pluginKey: string, cwd?: string): readonly PluginUiViewDto[] {
		const pack = getSciencePack(pluginKey);
		if (!pack) return [];
		return pack.views.map((view) => {
			const run = [...this.instances.values()].find(
				(i) =>
					(i.pluginKey === view.ownerPluginKey || i.pluginKey === pack.pluginKey) &&
					i.viewId === view.id &&
					(cwd === undefined || i.projectCwd === cwd),
			);
			return {
				id: view.id,
				name: view.name,
				ownerPluginKey: view.ownerPluginKey,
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
