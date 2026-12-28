import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { HostProfile } from "@drone/compute";
import type { PermissionMode, SessionRequestSource } from "@drone/shared";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import { resolveTrustTier } from "@gyoungwe/drone-contracts/permissions";
import { getChildEventCaller } from "../extensions/child-event-bus";
import type { PermissionRequestMeta } from "../permissions/gate";
import { makeRemoteCommandPolicy } from "../permissions/remote-command-policy";
import { normalizeSshHostTarget } from "../permissions/ssh-host-scope";
import type { ChildPermissionContext } from "../tools/subagent/child-permission-context";
import {
	clampTransferMaxBytes,
	resolveSafeLocalPath,
	SshTransferError,
	type SshTransferErrorCode,
	validateRemoteTransferPath,
} from "./ssh-transfer-security";

export const LAB_TOOLS_SSH_UPLOAD_TOPIC = "pi-lab-tools:ssh-upload/v1";
export const LAB_TOOLS_SSH_DOWNLOAD_TOPIC = "pi-lab-tools:ssh-download/v1";

export interface SshTransferRequest {
	readonly direction: "upload" | "download";
	readonly host: string;
	readonly localPath: string;
	readonly remotePath: string;
	readonly cwd?: string;
	readonly sessionId?: string;
	readonly maxBytes?: number;
}

export type SshTransferResult =
	| {
			readonly ok: true;
			readonly direction: "upload" | "download";
			readonly host: string;
			readonly localPath: string;
			readonly remotePath: string;
			readonly bytes: number;
			readonly sha256: string;
	  }
	| {
			readonly ok: false;
			readonly code: SshTransferErrorCode;
			readonly error: string;
	  };

export interface SshTransferExecutor {
	uploadFile(
		host: HostProfile,
		request: {
			readonly source: Uint8Array | string;
			readonly destination: string;
			readonly maxBytes?: number;
		},
	): Promise<void>;
	downloadFile(
		host: HostProfile,
		request: { readonly source: string; readonly maxBytes?: number },
	): Promise<Uint8Array>;
}

export interface SshTransferBridgeOptions {
	readonly agentDir: string;
	readonly defaultCwd: string;
	readonly mode: (sessionId: string | undefined) => PermissionMode;
	readonly resolveHost: (aliasOrHost: string) => Promise<HostProfile | undefined>;
	readonly executor: SshTransferExecutor;
	readonly allowedRoots?: (sessionId: string | undefined, cwd: string | undefined) => readonly string[];
	readonly expectedSessionId?: () => string | undefined;
	readonly allowChildSession?: boolean;
	readonly isReadOnlySession?: (sessionId: string | undefined) => boolean;
	readonly confirm?: (title: string, message: string, meta?: PermissionRequestMeta) => Promise<boolean>;
	readonly childContext?: (sessionId: string | undefined) => ChildPermissionContext | undefined;
	readonly onTransferSucceeded?: (info: {
		host: string;
		remotePath: string;
		cwd?: string;
		sessionId?: string;
	}) => void;
}

interface RawTransferPayload {
	v?: unknown;
	host?: unknown;
	localPath?: unknown;
	remotePath?: unknown;
	cwd?: unknown;
	sessionId?: unknown;
	maxBytes?: unknown;
	claim?: unknown;
	reply?: unknown;
}

function sha256Hex(data: Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

function isChildTainted(child: ChildPermissionContext | undefined): boolean {
	if (!child) return false;
	return child.tainted === true || resolveTrustTier(child) !== "internal";
}

function resolveRootsForRequest(
	req: SshTransferRequest,
	options: SshTransferBridgeOptions,
	child: ChildPermissionContext | undefined,
): readonly string[] {
	if (isChildTainted(child)) {
		if (!child?.runDir?.trim()) {
			throw new SshTransferError(
				"tainted_session",
				"Tainted sessions without an isolated run directory cannot download files over SSH",
			);
		}
		return [child.runDir.trim()];
	}
	if (options.allowedRoots) return options.allowedRoots(req.sessionId, options.defaultCwd);
	return [options.defaultCwd];
}

async function authorizeTransfer(
	req: SshTransferRequest,
	host: HostProfile,
	remotePath: string,
	options: SshTransferBridgeOptions,
	child: ChildPermissionContext | undefined,
): Promise<void> {
	const evaluate = makeRemoteCommandPolicy({ agentDir: options.agentDir, mode: options.mode });
	const policyCommand = `sftp ${req.direction} ${remotePath}`;
	const verdict = evaluate(policyCommand, {
		projectRoot: options.defaultCwd,
		sessionId: req.sessionId,
		host: host.host,
		username: host.username,
		port: host.port,
	});
	const tainted = isChildTainted(child);
	if (verdict.action === "deny") {
		throw new SshTransferError("policy_denied", verdict.reason);
	}
	if (verdict.action === "allow" && !tainted) return;
	if (!options.confirm) {
		throw new SshTransferError(
			"policy_denied",
			tainted
				? "Explicit human confirmation required for tainted session SSH transfer (no interactive confirmation available)"
				: "User approval required for SSH transfer (no interactive confirmation available)",
		);
	}
	const target = normalizeSshHostTarget({ host: host.host, username: host.username, port: host.port });
	const source: SessionRequestSource | undefined = child
		? { botName: child.botName, ...(child.taskSummary ? { taskSummary: child.taskSummary } : {}) }
		: undefined;
	const meta: PermissionRequestMeta = {
		kind: "command",
		sessionOnly: true,
		...(tainted || (verdict.action === "ask" && verdict.explicit) ? { explicit: true } : {}),
		...(!tainted && verdict.action === "ask" && verdict.sessionScope
			? { sessionScope: verdict.sessionScope }
			: {}),
		...(source ? { source } : {}),
	};
	const title =
		verdict.action === "ask" ? verdict.title : `[Tainted] ssh_${req.direction}: ${target ?? host.alias}`;
	const reason =
		verdict.action === "ask"
			? verdict.reason
			: "Tainted session requires explicit human confirmation for SSH file transfer.";
	const message = [
		reason,
		`Host: ${target ?? host.alias}`,
		`Tool: ssh_${req.direction}`,
		`Local: ${req.localPath}`,
		`Remote: ${remotePath}`,
	]
		.filter(Boolean)
		.join("\n\n");
	const approved = await options.confirm(title, message, meta);
	if (!approved) throw new SshTransferError("policy_denied", "User declined SSH file transfer");
}

async function performTransfer(
	direction: "upload" | "download",
	host: HostProfile,
	localPath: string,
	remotePath: string,
	maxBytes: number,
	executor: SshTransferExecutor,
	roots: readonly string[],
	deniedRoots?: readonly string[],
): Promise<Extract<SshTransferResult, { ok: true }>> {
	if (direction === "upload") {
		const data = await readFile(localPath);
		if (data.byteLength > maxBytes) {
			throw new SshTransferError("size_limit_exceeded", `Upload exceeds ${maxBytes} bytes limit`);
		}
		await executor.uploadFile(host, { source: data, destination: remotePath, maxBytes });
		return {
			ok: true,
			direction,
			host: host.alias,
			localPath,
			remotePath,
			bytes: data.byteLength,
			sha256: sha256Hex(data),
		};
	}
	const data = await executor.downloadFile(host, { source: remotePath, maxBytes });
	if (data.byteLength > maxBytes) {
		throw new SshTransferError("size_limit_exceeded", `Download exceeds ${maxBytes} bytes limit`);
	}
	await mkdir(dirname(localPath), { recursive: true });
	const verifiedWritePath = await resolveSafeLocalPath(localPath, roots, "write", maxBytes, { deniedRoots });
	await writeFile(verifiedWritePath, data);
	return {
		ok: true,
		direction,
		host: host.alias,
		localPath: verifiedWritePath,
		remotePath,
		bytes: data.byteLength,
		sha256: sha256Hex(data),
	};
}

/** Execute a validated, zero-Base64 SSH file transfer reusing host SFTP/SCP transports. */
export async function executeSshTransfer(
	req: SshTransferRequest,
	options: SshTransferBridgeOptions,
): Promise<SshTransferResult> {
	try {
		if (options.isReadOnlySession?.(req.sessionId)) {
			throw new SshTransferError("readonly_session", "Read-only sessions cannot perform SSH file transfers");
		}
		const child = options.childContext?.(req.sessionId);
		if (isChildTainted(child) && req.direction === "upload") {
			throw new SshTransferError(
				"tainted_session",
				"Tainted sessions are blocked from uploading workspace files over SSH",
			);
		}
		const hostKey = typeof req.host === "string" ? req.host.trim() : "";
		if (!hostKey) throw new SshTransferError("invalid_request", "SSH host alias is required");
		const host = await options.resolveHost(hostKey);
		if (!host) throw new SshTransferError("host_not_found", `Unknown SSH host: ${hostKey}`);
		if (host.host === "local" || host.alias === "local") {
			throw new SshTransferError("host_not_allowed", "Local host is not allowed for SSH file transfer");
		}
		const remotePath = validateRemoteTransferPath(req.remotePath);
		const maxBytes = clampTransferMaxBytes(req.maxBytes);
		const roots = resolveRootsForRequest(req, options, child);
		const deniedRoots = req.direction === "download" ? child?.protectedDataDirs : undefined;
		const localPath = await resolveSafeLocalPath(
			req.localPath,
			roots,
			req.direction === "upload" ? "read" : "write",
			maxBytes,
			{ baseCwd: req.cwd, deniedRoots },
		);
		await authorizeTransfer(req, host, remotePath, options, child);
		const result = await performTransfer(
			req.direction,
			host,
			localPath,
			remotePath,
			maxBytes,
			options.executor,
			roots,
			deniedRoots,
		);
		options.onTransferSucceeded?.({
			host: host.alias,
			remotePath,
			cwd: req.cwd ?? options.defaultCwd,
			sessionId: req.sessionId,
		});
		return result;
	} catch (error) {
		if (error instanceof SshTransferError) return { ok: false, code: error.code, error: error.message };
		const msg = error instanceof Error ? error.message : String(error);
		if (/exceeds limit/iu.test(msg)) return { ok: false, code: "size_limit_exceeded", error: msg };
		return { ok: false, code: "transfer_failed", error: msg };
	}
}

function sessionMatches(sessionId: string | undefined, options: SshTransferBridgeOptions): boolean {
	const expected = options.expectedSessionId?.();
	if (options.allowChildSession === true) {
		return Boolean(sessionId && (sessionId === expected || options.childContext?.(sessionId)));
	}
	return !expected || sessionId === expected;
}

function handleTransferEvent(
	direction: "upload" | "download",
	raw: unknown,
	options: SshTransferBridgeOptions,
): void {
	if (!raw || typeof raw !== "object") return;
	const payload = raw as RawTransferPayload;
	if (payload.v !== 1 || typeof payload.claim !== "function" || typeof payload.reply !== "function") return;
	const callerSessionId = getChildEventCaller(raw);
	if (callerSessionId && (options.allowChildSession !== true || !options.childContext?.(callerSessionId)))
		return;
	const sessionId =
		callerSessionId ?? (typeof payload.sessionId === "string" ? payload.sessionId : undefined);
	if (!sessionMatches(sessionId, options)) return;
	(payload.claim as () => void)();
	const reply = payload.reply as (result: SshTransferResult) => void;
	if (
		typeof payload.host !== "string" ||
		typeof payload.localPath !== "string" ||
		typeof payload.remotePath !== "string"
	) {
		reply({
			ok: false,
			code: "invalid_request",
			error: "host, localPath, and remotePath strings are required",
		});
		return;
	}
	void executeSshTransfer(
		{
			direction,
			host: payload.host,
			localPath: payload.localPath,
			remotePath: payload.remotePath,
			cwd: typeof payload.cwd === "string" ? payload.cwd : undefined,
			sessionId,
			maxBytes: typeof payload.maxBytes === "number" ? payload.maxBytes : undefined,
		},
		options,
	).then(reply, (error: unknown) =>
		reply({
			ok: false,
			code: "transfer_failed",
			error: error instanceof Error ? error.message : String(error),
		}),
	);
}

/**
 * Bridge `@gyoungwe/pi-lab-tools`'s `pi-lab-tools:ssh-upload/v1` and `pi-lab-tools:ssh-download/v1`
 * requests to Drone's native SFTP/SCP runner transports with full workspace/policy/taint guards.
 */
export function answerLabToolsSshTransfer(bus: EventBus, options: SshTransferBridgeOptions): () => void {
	const offUpload = bus.on(LAB_TOOLS_SSH_UPLOAD_TOPIC, (raw: unknown) =>
		handleTransferEvent("upload", raw, options),
	);
	const offDownload = bus.on(LAB_TOOLS_SSH_DOWNLOAD_TOPIC, (raw: unknown) =>
		handleTransferEvent("download", raw, options),
	);
	return () => {
		offUpload();
		offDownload();
	};
}
