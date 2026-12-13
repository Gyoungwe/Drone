import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { WaitRelayService } from "../dispatch/wait-relay";
import { dailyWorkspaceDir } from "../memory/placement";
import type { RegisteredSession } from "../session/registry";
import type { SessionService } from "../session-service";
import type { ComputeService } from "./compute";
import { attachComputeJobWakeup } from "./compute-job-wakeup";
import { ItemsService } from "./items";

export function resolveWaitCwd(projectDir: string | undefined, fallback: string): string {
	const dir = typeof projectDir === "string" ? projectDir.trim() : "";
	if (dir && !dir.includes("\0") && isAbsolute(dir)) {
		try {
			if (existsSync(dir) && statSync(dir).isDirectory()) return dir;
		} catch {
			/* fall back to default cwd */
		}
	}
	return fallback;
}

/** Wait/answer commands go to a writable main session; live pi-bots children reject direct prompts. */
export function isCommandTarget(entry: RegisteredSession | undefined): entry is RegisteredSession {
	return Boolean(entry && !entry.readOnly && entry.sessionKind !== "subagent");
}

async function runWithTempSession(
	sessions: SessionService,
	cwd: string,
	work: (sessionId: string) => Promise<unknown>,
): Promise<void> {
	const created = await sessions.createSession({ cwd });
	try {
		await work(created.sessionId);
	} finally {
		await sessions.closeSession(created.sessionId).catch(() => undefined);
	}
}

export interface WaitCompositionDeps {
	readonly sessions: SessionService;
	readonly compute: ComputeService;
	readonly defaultCwd?: string;
	readonly dailyDiscovery?: boolean;
}

export function composeItemsAndWaits(deps: WaitCompositionDeps): {
	waitRelay: WaitRelayService;
	items: ItemsService;
	dispose: () => void;
} {
	const { sessions, compute } = deps;
	const fallbackCwd = () => deps.defaultCwd ?? dailyWorkspaceDir();
	let waitRelay!: WaitRelayService;
	const items = new ItemsService({
		bots: sessions.bots,
		sendAnswerCommand: async (item, command) => {
			const existing = item.linkedSessions.map((id) => sessions.registry.get(id)).find(isCommandTarget);
			if (existing) {
				await sessions.prompt(existing.session.sessionId, command);
				return;
			}
			await runWithTempSession(sessions, fallbackCwd(), (id) => sessions.prompt(id, command));
		},
		sendWaitCommand: async (wait, command) => {
			const existing = sessions.registry.list().find(isCommandTarget);
			if (existing) {
				await sessions.prompt(existing.session.sessionId, command);
				return;
			}
			const cwd = resolveWaitCwd(wait.projectDir, fallbackCwd());
			await runWithTempSession(sessions, cwd, (id) => sessions.prompt(id, command));
		},
		triggerWaitNow: (wait) => waitRelay.triggerNow(wait),
		onWaitCancelled: () => {
			void waitRelay.refresh();
		},
		onWaitUpdated: () => {
			void waitRelay.refresh();
		},
	});
	waitRelay = new WaitRelayService({
		bots: sessions.bots,
		broadcastEvent: (topic, payload) => sessions.broadcastPiBotsEvent(topic, payload),
		wakeBot: async (wait, reason) => {
			const cwd = resolveWaitCwd(wait.projectDir, fallbackCwd());
			await runWithTempSession(sessions, cwd, async (id) => {
				if (reason === "deadline-expired") {
					sessions.broadcastPiBotsEvent("wait.deadline_expired", { waitId: wait.id });
				}
				await sessions.prompt(id, `/bot run ${wait.botId} --source schedule ${wait.prompt}`);
			});
		},
		onFired: (wait) => {
			items.notify({ reason: "wait-triggered", waitId: wait.id });
		},
	});
	sessions.onPiBotsWaitChanged = (payload) => {
		void waitRelay.refresh();
		items.notify({
			reason: "wait-changed",
			...(typeof payload.waitId === "string" ? { waitId: payload.waitId } : {}),
		});
	};
	sessions.onPiBotsWaitTriggered = (payload) => {
		items.notify({
			reason: "wait-triggered",
			...(typeof payload.waitId === "string" ? { waitId: payload.waitId } : {}),
		});
	};
	sessions.onPiBotsItemAnswered = (payload) => {
		items.notify({
			reason: "item-answered",
			...(typeof payload.itemId === "string" ? { itemId: payload.itemId } : {}),
		});
	};
	const detachComputeWaits = attachComputeJobWakeup({ compute, waitRelay });
	if (deps.dailyDiscovery !== false) void waitRelay.refresh();
	return {
		waitRelay,
		items,
		dispose: () => {
			waitRelay.stop();
			detachComputeWaits();
		},
	};
}
