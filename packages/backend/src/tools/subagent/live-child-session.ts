import type { AgentSession } from "../../session-engine/sdk";
import type { SpawnBotChildDeps, SpawnBotChildRequest } from "./runner";

export type RegisterLiveSubagentSession = (input: {
	session: AgentSession;
	cwd: string;
	parentSessionId: string;
	botName: string;
	runId: string;
}) => void | (() => void) | Promise<undefined | (() => void)>;

export interface LiveChildSessionHostDependencies {
	registerLiveSubagentSession?: RegisterLiveSubagentSession;
	sendLiveSubagentMessage?: (
		sessionId: string,
		parentSessionId: string,
		text: string,
		mode: "steer" | "followUp",
		source: "user" | "parent",
	) => Promise<unknown>;
	startLiveSubagentSession?: (sessionId: string, parentSessionId: string, text: string) => Promise<void>;
	stopLiveSubagentSession?: (sessionId: string, parentSessionId: string) => Promise<void>;
}

export interface LiveChildSessionControls {
	prompt(text: string): Promise<void>;
	steer(text: string): Promise<void>;
	followUp(text: string): Promise<void>;
	abort(): Promise<void>;
	unregister(): void;
}

/** Connect the Pi Bot handle to the registered host session and shared write queue. */
export async function createLiveChildSessionControls(
	deps: SpawnBotChildDeps,
	req: SpawnBotChildRequest,
	session: AgentSession,
	ensureBound: () => Promise<void>,
	resetTurn: () => void,
): Promise<LiveChildSessionControls> {
	let unregister: (() => void) | undefined;
	if (req.runId && req.parentSessionId && deps.registerLiveSubagentSession) {
		const input = {
			session,
			cwd: req.cwd,
			parentSessionId: req.parentSessionId,
			botName: req.botName ?? req.botId,
			runId: req.runId,
		};
		let release: Awaited<ReturnType<typeof deps.registerLiveSubagentSession>>;
		try {
			release = await deps.registerLiveSubagentSession(input);
		} catch (error) {
			// Another owner holds this child id: never leave a second SDK session on the same file.
			session.dispose();
			throw error;
		}
		if (typeof release === "function") unregister = release;
	}
	const send = async (text: string, mode: "steer" | "followUp") => {
		await ensureBound();
		resetTurn();
		if (deps.sendLiveSubagentMessage) {
			const source = text.startsWith("[user]") ? "user" : "parent";
			await deps.sendLiveSubagentMessage(session.sessionId, req.parentSessionId ?? "", text, mode, source);
			return;
		}
		await (mode === "steer" ? session.steer(text) : session.followUp(text));
	};
	return {
		prompt: async (text) => {
			await ensureBound();
			resetTurn();
			if (deps.startLiveSubagentSession && req.parentSessionId) {
				// The host queue resolves at preflight; pi-bots' completion gate needs native
				// prompt semantics (resolve after the run), or it settles a still-working child.
				await deps.startLiveSubagentSession(session.sessionId, req.parentSessionId, text);
				await session.waitForIdle();
			} else await session.prompt(text);
		},
		steer: (text) => send(text, "steer"),
		followUp: (text) => send(text, "followUp"),
		abort: async () => {
			await ensureBound();
			if (deps.stopLiveSubagentSession && req.parentSessionId)
				return deps.stopLiveSubagentSession(session.sessionId, req.parentSessionId);
			await session.abort();
		},
		unregister: () => unregister?.(),
	};
}
