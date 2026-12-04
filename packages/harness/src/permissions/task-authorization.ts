import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, parse, relative, resolve, sep } from "node:path";

/** How long a confirmed dialog may back one `pi-core:task.authorized` claim. */
const CONFIRMATION_TTL_MS = 30_000;
const MAX_WRITE_ROOTS = 8;

interface Confirmation {
	readonly lines: ReadonlySet<string>;
	readonly at: number;
}

export interface TaskAuthorizationClaim {
	readonly taskId: string;
	readonly writeRoots: readonly string[];
	readonly contractHash: string;
}

export interface PermissionEventBus {
	on(channel: string, handler: (data: unknown) => void): () => void;
	emit(channel: string, data: unknown): void;
}

const inside = (root: string, path: string) => {
	const part = relative(root, path);
	return part === "" || (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`));
};

function canonicalDirectory(path: string): string | undefined {
	try {
		const real = realpathSync(path);
		return statSync(real).isDirectory() ? real : undefined;
	} catch {
		return undefined;
	}
}

/** Never a drive root, the home directory or one of its parents. */
function tooBroad(root: string): boolean {
	const home = realpathSync(homedir());
	return root === parse(root).root || inside(root, home);
}

/**
 * Task write authorization for pure Pi extensions (pi-core README "Trust on the bus").
 *
 * `pi-core:task.authorized` is a claim, not a grant. A claim is honoured only when the same session
 * answered "yes" moments before to a confirm dialog the harness/host itself rendered, and every claimed root
 * equals one whole `- <root>` line of that dialog. Roots are clamped to the session's project, the
 * matching confirmation is consumed, and a later claim can never widen a live grant. `null` from
 * anyone revokes.
 */
export class TaskAuthorizations {
	private readonly confirmations = new Map<string, Confirmation[]>();
	private readonly grants = new Map<string, { claim: TaskAuthorizationClaim; roots: string[] }>();

	constructor(private readonly now: () => number = Date.now) {}

	/** Called by the trusted UI bridge for every answered `ctx.ui.confirm`. */
	recordConfirmation(sessionId: string, message: string, approved: boolean): void {
		if (!approved) return;
		const lines = new Set(
			message
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line.startsWith("- "))
				.map((line) => line.slice(2).trim()),
		);
		if (!lines.size) return;
		const live = this.live(sessionId);
		this.confirmations.set(sessionId, [...live, { lines, at: this.now() }]);
	}

	private live(sessionId: string): Confirmation[] {
		const cutoff = this.now() - CONFIRMATION_TTL_MS;
		return (this.confirmations.get(sessionId) ?? []).filter((item) => item.at >= cutoff);
	}

	/**
	 * Apply one claim for the session the harness/host itself attributes it to. Returns the roots in force.
	 * `cwd` is the trusted session cwd; the payload's cwd is never used.
	 */
	apply(sessionId: string, cwd: string, claim: TaskAuthorizationClaim | null): readonly string[] {
		if (claim === null) {
			this.grants.delete(sessionId);
			return [];
		}
		const current = this.grants.get(sessionId);
		if (
			current &&
			current.claim.taskId === claim.taskId &&
			current.claim.contractHash === claim.contractHash
		) {
			// Same task: keep the confirmed roots; a narrowing update only drops roots.
			const narrowed = current.roots.filter((root) =>
				claim.writeRoots.some((r) => canonicalDirectory(resolve(cwd, r)) === root),
			);
			current.roots.splice(0, current.roots.length, ...narrowed);
			return current.roots;
		}
		const roots = this.confirmedRoots(sessionId, cwd, claim);
		if (!roots) return current?.roots ?? [];
		this.grants.set(sessionId, { claim, roots });
		return roots;
	}

	private confirmedRoots(
		sessionId: string,
		cwd: string,
		claim: TaskAuthorizationClaim,
	): string[] | undefined {
		if (!claim.writeRoots.length || claim.writeRoots.length > MAX_WRITE_ROOTS) return undefined;
		const live = this.live(sessionId);
		const index = live.findIndex((item) => claim.writeRoots.every((root) => item.lines.has(root)));
		if (index < 0) return undefined;
		const project = canonicalDirectory(cwd);
		if (!project) return undefined;
		const roots: string[] = [];
		for (const root of claim.writeRoots) {
			const real = canonicalDirectory(resolve(cwd, root));
			if (!real || tooBroad(real) || !inside(project, real)) return undefined;
			if (!roots.includes(real)) roots.push(real);
		}
		live.splice(index, 1);
		this.confirmations.set(sessionId, live);
		return roots;
	}

	/** Write roots in force for the permission gate. */
	writeRoots(sessionId: string | undefined): readonly string[] | undefined {
		return sessionId ? this.grants.get(sessionId)?.roots : undefined;
	}

	/** `pi-core:task.read-check`: the file must sit inside a root this harness/host granted. */
	allowsRead(sessionId: string, path: string): boolean {
		const roots = this.grants.get(sessionId)?.roots;
		if (!roots?.length) return false;
		let real: string;
		try {
			real = realpathSync(path);
		} catch {
			return false;
		}
		return roots.some((root) => inside(root, real));
	}

	forget(sessionId: string): void {
		this.grants.delete(sessionId);
		this.confirmations.delete(sessionId);
	}
}

type Payload = Record<string, unknown>;
const isPayload = (value: unknown): value is Payload =>
	value !== null && typeof value === "object" && (value as Payload).v === 1;
const replyOf = (payload: Payload) =>
	typeof payload.reply === "function" ? (payload.reply as (value: unknown) => void) : undefined;

/**
 * Subscribe to `pi-core:task.authorized` and `pi-core:task.read-check` for one session.
 * Always uses the session's trusted `cwd`, never `payload.cwd`.
 */
export function attachTaskAuthorizationListeners(
	bus: PermissionEventBus,
	authorizations: TaskAuthorizations,
	session: { readonly id: string; readonly cwd: string },
	onApplied?: (info: { taskId: string; roots: number }) => void,
): (() => void)[] {
	return [
		bus.on("pi-core:task.authorized", (raw) => {
			if (!isPayload(raw) || raw.sessionId !== session.id) return;
			const claim = raw.authorization as {
				taskId?: unknown;
				writeRoots?: unknown;
				contractHash?: unknown;
			} | null;
			if (claim === null) {
				authorizations.apply(session.id, session.cwd, null);
				return;
			}
			if (
				typeof claim?.taskId !== "string" ||
				typeof claim.contractHash !== "string" ||
				!Array.isArray(claim.writeRoots) ||
				!claim.writeRoots.every((root) => typeof root === "string")
			) {
				return;
			}
			const roots = authorizations.apply(session.id, session.cwd, {
				taskId: claim.taskId,
				contractHash: claim.contractHash,
				writeRoots: claim.writeRoots as string[],
			});
			onApplied?.({ taskId: claim.taskId, roots: roots.length });
		}),
		bus.on("pi-core:task.read-check", (raw) => {
			if (!isPayload(raw) || raw.sessionId !== session.id || typeof raw.path !== "string") return;
			replyOf(raw)?.(authorizations.allowsRead(session.id, raw.path));
		}),
	];
}
