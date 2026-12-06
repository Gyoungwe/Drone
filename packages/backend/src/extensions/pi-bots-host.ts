import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { PermissionMode } from "@drone/shared";
import type { BotHostRuntime } from "../bots/host-runtime";
import { createLogger } from "../log";
import type { PermissionGate, PermissionRequestMeta } from "../permissions/gate";
import type { AskGate } from "../session/ask-gate";
import type { SessionTraces } from "../session/traces";
import type { EventBus, ModelRuntime } from "../session-engine/sdk";
import { spawnBotChildSession } from "../tools/subagent/runner";
import { acquireNativeSubagentSlot, runAsBackground } from "../tools/subagent/slots";
import type { HarnessHost } from "./harness-host";

const log = createLogger("pi-bots-host");

export const PI_BOTS_EVENTS = Object.freeze({
	bundledVerify: "pi-bots:bundled.verify/v1",
	approvalConfirm: "pi-bots:approval.confirm/v1",
	slot: "pi-bots:slot/v1",
	sessionSpawn: "pi-bots:session.spawn/v1",
	handoffSign: "pi-bots:handoff.sign/v1",
	handoffVerify: "pi-bots:handoff.verify/v1",
	itemAnswered: "pi-bots:item.answered/v1",
	waitChanged: "pi-bots:wait.changed/v1",
	waitTriggered: "pi-bots:wait.triggered/v1",
	eventEmit: "pi-bots:event.emit/v1",
});

export interface PiBotsHostDeps {
	readonly bots: BotHostRuntime;
	readonly cwd: string;
	readonly extensionHarness?: HarnessHost;
	readonly getModelRuntime: () => Promise<ModelRuntime>;
	readonly getSubagentModel: (agentName: string) => Promise<string | undefined>;
	readonly gate?: PermissionGate;
	readonly askGate?: Pick<AskGate, "ask"> & { boundSessionId?: () => string };
	readonly confirm?: (title: string, message: string, meta?: PermissionRequestMeta) => Promise<boolean>;
	readonly traces?: SessionTraces;
	readonly parentMode?: (parentSessionId: string) => PermissionMode;
	readonly parentModel?: (parentSessionId: string) => ReturnType<ModelRuntime["getModel"]>;
	readonly projectTrusted: () => boolean;
	readonly onWaitChanged?: (payload: Record<string, unknown>) => void;
	readonly onWaitTriggered?: (payload: Record<string, unknown>) => void;
	readonly onItemAnswered?: (payload: Record<string, unknown>) => void;
}

type BusPayload = Record<string, unknown>;
const isV1 = (raw: unknown): raw is BusPayload & { reply?: (value: unknown) => void } =>
	Boolean(raw) && typeof raw === "object" && (raw as BusPayload).v === 1;

function attachBundledVerify(bus: EventBus, bots: BotHostRuntime): () => void {
	return bus.on(PI_BOTS_EVENTS.bundledVerify, (raw) => {
		if (!isV1(raw) || typeof raw.reply !== "function") return;
		const sourcePath =
			typeof raw.path === "string" ? raw.path : typeof raw.sourcePath === "string" ? raw.sourcePath : "";
		const sha256 = typeof raw.sha256 === "string" ? raw.sha256 : "";
		const botId = typeof raw.botId === "string" ? raw.botId : undefined;
		const res = bots.verifyBundled(sourcePath, sha256, botId);
		raw.reply({
			verified: res.ok,
			...(res.error ? { reason: res.error } : {}),
			ok: res.ok,
			...(res.error ? { error: res.error } : {}),
		});
	});
}

function buildApprovalMessage(input: {
	botId: string;
	name: string;
	sourcePath: string;
	sourceKind: string;
	sha256: string;
	tools: string[];
	prompt: string;
	verificationError?: string;
}): string {
	return [
		`Bot: ${input.name} (id: ${input.botId})`,
		`Source: ${input.sourcePath} (${input.sourceKind}) — may have been written by an assistant`,
		`SHA-256: ${input.sha256}`,
		`Tools: ${input.tools.join(", ") || "(none)"}`,
		...(input.verificationError ? [`Warning: ${input.verificationError}`] : []),
		"",
		"Full prompt:",
		input.prompt,
	].join("\n");
}

async function resolveApprovalConfirm(
	deps: PiBotsHostDeps,
	input: {
		botId: string;
		name: string;
		sourcePath: string;
		sourceKind: string;
		sha256: string;
		tools: string[];
		prompt: string;
		verificationError?: string;
	},
): Promise<{ approved: boolean; reason?: string }> {
	try {
		if (
			deps.bots.isConfirmed(input.sourcePath, input.sha256) ||
			(await deps.bots.recallConfirmed(input.sourcePath, input.sha256))
		) {
			return { approved: true };
		}
		if (!deps.confirm) {
			return {
				approved: false,
				reason: `needs-confirmation: unattended run cannot confirm bot "${input.botId}"`,
			};
		}
		const revisionBefore = deps.bots.confirmationRevision(input.sourcePath);
		const approved = await deps.confirm(
			`Confirm first use of bot "${input.name}"`,
			buildApprovalMessage(input),
			{
				kind: "bot-definition",
				explicit: true,
				sessionOnly: true,
			},
		);
		if (!approved) {
			return { approved: false, reason: `User declined bot "${input.botId}".` };
		}
		if (deps.bots.confirmationRevision(input.sourcePath) !== revisionBefore) {
			if (deps.bots.isConfirmed(input.sourcePath, input.sha256)) return { approved: true };
			return {
				approved: false,
				reason: `bot-definition-changed: "${input.botId}" changed or was removed while awaiting confirmation`,
			};
		}
		await deps.bots.rememberConfirmation(input.sourcePath, input.sha256);
		return { approved: true };
	} catch (error: unknown) {
		return {
			approved: false,
			reason: error instanceof Error ? error.message : String(error),
		};
	}
}

function attachApprovalConfirm(bus: EventBus, deps: PiBotsHostDeps): () => void {
	const inFlight = new Map<string, Promise<{ approved: boolean; reason?: string }>>();
	return bus.on(PI_BOTS_EVENTS.approvalConfirm, (raw) => {
		if (!isV1(raw) || typeof raw.reply !== "function") return;
		const botId = typeof raw.botId === "string" ? raw.botId : "unknown";
		const name = typeof raw.name === "string" ? raw.name : botId;
		const sourcePath = typeof raw.sourcePath === "string" ? raw.sourcePath.trim() : "";
		const sourceKind = typeof raw.sourceKind === "string" ? raw.sourceKind : "unknown";
		const sha256 = typeof raw.sha256 === "string" ? raw.sha256.trim() : "";
		const tools = Array.isArray(raw.tools) ? raw.tools.map(String) : [];
		const prompt = typeof raw.prompt === "string" ? raw.prompt : "";
		const verificationError = typeof raw.verificationError === "string" ? raw.verificationError : undefined;

		if (!sourcePath || !sha256) {
			raw.reply({
				approved: false,
				reason: `invalid-confirmation-request: missing sourcePath or sha256 for bot "${botId}"`,
			});
			return;
		}
		const key = `${resolve(sourcePath)}\0${sha256}`;
		const existing = inFlight.get(key);
		if (existing) {
			raw.reply(existing);
			return;
		}
		const pending = resolveApprovalConfirm(deps, {
			botId,
			name,
			sourcePath,
			sourceKind,
			sha256,
			tools,
			prompt,
			verificationError,
		}).finally(() => {
			if (inFlight.get(key) === pending) inFlight.delete(key);
		});
		inFlight.set(key, pending);
		raw.reply(pending);
	});
}

function attachSlotBridge(bus: EventBus, cwd: string): () => void {
	const leases = new Map<string, () => void>();
	return bus.on(PI_BOTS_EVENTS.slot, (raw) => {
		if (!isV1(raw) || typeof raw.reply !== "function") return;
		const action = raw.action;
		if (action === "acquire") {
			const background = raw.background === true;
			const acquire = () => acquireNativeSubagentSlot(cwd, undefined);
			raw.reply(
				(background ? runAsBackground(acquire) : acquire())
					.then((release) => {
						const leaseId = randomUUID();
						leases.set(leaseId, release);
						return { granted: true, leaseId };
					})
					.catch((error: unknown) => ({
						granted: false,
						reason: error instanceof Error ? error.message : String(error),
					})),
			);
			return;
		}
		if (action === "release") {
			const leaseId = typeof raw.leaseId === "string" ? raw.leaseId : "";
			const release = leases.get(leaseId);
			if (release) {
				leases.delete(leaseId);
				release();
			}
			raw.reply({ released: true });
		}
	});
}

function handoffSignPayload(raw: BusPayload): unknown {
	if (raw.payload !== undefined) return raw.payload;
	return {
		id: raw.handoffId,
		runId: raw.runId,
		botId: raw.botId,
		verdict: raw.verdict,
		reviewedFiles: raw.reviewedFiles,
	};
}

function attachHandoffSigning(bus: EventBus, bots: BotHostRuntime): (() => void)[] {
	return [
		bus.on(PI_BOTS_EVENTS.handoffSign, (raw) => {
			if (!isV1(raw) || typeof raw.reply !== "function") return;
			const payload = handoffSignPayload(raw);
			raw.reply(
				bots.signing.ready().then((available) => {
					if (!available) return { signed: false };
					const signature = bots.signing.signPayload(payload);
					return signature
						? { signed: true, signature, keyId: "host-keychain", signatureKeyId: "host-keychain" }
						: { signed: false };
				}),
			);
		}),
		bus.on(PI_BOTS_EVENTS.handoffVerify, (raw) => {
			if (!isV1(raw) || typeof raw.reply !== "function") return;
			const signature = typeof raw.signature === "string" ? raw.signature : undefined;
			raw.reply(
				bots.signing.ready().then((available) => {
					if (!available) return { valid: false, reason: "signing-unavailable" };
					const valid = bots.signing.verifyPayload(raw.payload, signature);
					return valid ? { valid: true } : { valid: false, reason: "signature-mismatch" };
				}),
			);
		}),
	];
}

const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function parseSessionSpawnReq(raw: BusPayload, deps: PiBotsHostDeps) {
	const runContext = (raw.runContext ?? {}) as {
		depth?: unknown;
		parentHasUser?: unknown;
		background?: unknown;
		bot?: {
			name?: unknown;
			sourcePath?: unknown;
			mcpServers?: unknown;
			memoryAccess?: { project?: unknown; global?: unknown };
		};
	};
	const botId = typeof raw.botId === "string" ? raw.botId : "bot";
	const depth =
		typeof runContext.depth === "number" && Number.isInteger(runContext.depth) && runContext.depth >= 1
			? runContext.depth
			: 2;
	const isBackground = raw.background === true || runContext.background === true;
	const mcpServers = strList(raw.mcpServers ?? runContext.bot?.mcpServers);
	return {
		botId,
		botName: typeof runContext.bot?.name === "string" ? runContext.bot.name : botId,
		cwd: typeof raw.cwd === "string" ? raw.cwd : deps.cwd,
		tools: strList(raw.tools),
		extensions: strList(raw.extensions),
		skills: strList(raw.skills),
		...(mcpServers.length ? { mcpServers } : {}),
		...(typeof runContext.bot?.sourcePath === "string" ? { sourcePath: runContext.bot.sourcePath } : {}),
		promptSegments: strList(raw.promptSegments),
		model: typeof raw.model === "string" ? raw.model : undefined,
		memoryAccess: runContext.bot?.memoryAccess,
		parentSessionId: typeof raw.parentSessionId === "string" ? raw.parentSessionId : undefined,
		depth,
		parentHasUser: runContext.parentHasUser === true && !isBackground && Boolean(deps.gate),
		permission: (raw.permission === "full" ? "full" : "ask") as "ask" | "full",
	};
}

function attachSessionSpawn(bus: EventBus, deps: PiBotsHostDeps): () => void {
	return bus.on(PI_BOTS_EVENTS.sessionSpawn, (raw) => {
		if (!isV1(raw) || typeof raw.reply !== "function") return;
		const req = parseSessionSpawnReq(raw, deps);
		raw.reply(
			spawnBotChildSession(
				{
					eventBus: bus,
					bots: deps.bots,
					extensionHarness: deps.extensionHarness,
					getModelRuntime: deps.getModelRuntime,
					getSubagentModel: deps.getSubagentModel,
					gate: deps.gate,
					askGate: deps.askGate,
					traces: deps.traces,
					parentMode: deps.parentMode,
					parentModel: deps.parentModel,
					projectTrusted: deps.projectTrusted(),
					agentDir: deps.bots.agentDir(),
				},
				req,
			)
				.then((session) => ({ session }))
				.catch((error: unknown) => {
					log.error("pi-bots session spawn failed", { botId: req.botId, error: String(error) });
					throw error;
				}),
		);
	});
}

/**
 * Attach all Drone host responders for `@gyoungwe/pi-bots` onto the shared `eventBus`.
 */
export function attachPiBotsHostListeners(bus: EventBus, deps: PiBotsHostDeps): () => void {
	const offs: Array<() => void> = [
		attachBundledVerify(bus, deps.bots),
		attachApprovalConfirm(bus, deps),
		attachSlotBridge(bus, deps.cwd),
		...attachHandoffSigning(bus, deps.bots),
		attachSessionSpawn(bus, deps),
	];
	if (deps.onWaitChanged) {
		offs.push(
			bus.on(PI_BOTS_EVENTS.waitChanged, (raw) => {
				if (isV1(raw)) deps.onWaitChanged?.(raw);
			}),
		);
	}
	if (deps.onWaitTriggered) {
		offs.push(
			bus.on(PI_BOTS_EVENTS.waitTriggered, (raw) => {
				if (isV1(raw)) deps.onWaitTriggered?.(raw);
			}),
		);
	}
	if (deps.onItemAnswered) {
		offs.push(
			bus.on(PI_BOTS_EVENTS.itemAnswered, (raw) => {
				if (isV1(raw)) deps.onItemAnswered?.(raw);
			}),
		);
	}
	return () => {
		for (const off of offs) off();
	};
}
