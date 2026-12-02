import type { MessageKey } from "../../i18n";

/**
 * Bot 宿主接口抛出的稳定错误码（`services/bots.ts`：错误文本以「码: 说明」开头；经 IPC 后前面可能多一段
 * 「Error invoking remote method …」）。每个码都有人话，见 i18n `bots.errors`。
 */
export const BOT_ERROR_CODES = [
	"bot-name-missing",
	"bot-name-reserved",
	"bot-id-invalid",
	"bot-not-builtin",
	"bot-not-found",
	"bot-bundled-unverified",
	"bot-definition-changed",
	"bot-id-reserved",
	"bot-main-cannot-disable",
] as const;
export type BotErrorCode = (typeof BOT_ERROR_CODES)[number];

export interface BotErrorInfo {
	code: BotErrorCode | "unknown";
	/** 码后面的说明（名字、编号等），没有码时是整段原文。 */
	detail: string;
}

export function parseBotError(error: unknown): BotErrorInfo {
	const message = error instanceof Error ? error.message : String(error);
	for (const code of BOT_ERROR_CODES) {
		const at = message.indexOf(`${code}:`);
		if (at < 0) continue;
		const rest = message.slice(at + code.length + 1).trim();
		const quoted = /^"([^"]*)"/u.exec(rest)?.[1];
		return { code, detail: quoted ?? rest.split(/\s/u)[0] ?? "" };
	}
	return { code: "unknown", detail: message };
}

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

export function botErrorText(t: Translate, error: unknown): string {
	const info = parseBotError(error);
	return t(`bots.errors.${info.code}`, { detail: info.detail });
}
