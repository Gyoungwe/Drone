import type { BotProposalDraft } from "./bots-schemas";

export interface BotScope {
	cwd?: string;
}

export interface BotTarget {
	id: string;
	cwd?: string;
}

export interface BotApproveInput {
	id: string;
	digest: string;
	cwd?: string;
}

export interface BotRunQuery {
	botId: string;
	projectDir?: string;
	offset?: number;
	limit?: number;
}

export interface CreateBotFromProposalInput {
	draft: BotProposalDraft;
	overwrite?: boolean;
}

export interface ResetBotCapabilitiesInput {
	botId: string;
	cwd?: string;
}
