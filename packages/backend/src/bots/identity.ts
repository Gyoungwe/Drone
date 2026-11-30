import { createHash, randomBytes } from "node:crypto";
import { basename, resolve } from "node:path";
import type { BotSource } from "@drone/shared";

/** bot id：小写字母数字与连字符，1–64 位；建好后不变。 */
export const BOT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** 自带 bot 的固定 id（随包定义文件里写死：main、literature、knowledge、analysis、review；scout 是宿主内置的只读侦察）。 */
export const MAIN_BOT_ID = "main";
export const SCOUT_BOT_ID = "scout";
/** 随包的分析 bot 与审核 bot（交付闸门、结果目录、只读记忆都按编号认，不按名字）。 */
export const ANALYSIS_BOT_ID = "analysis";
export const REVIEW_BOT_ID = "review";
/** 草稿问题的参数：因为没有可用的系统钥匙串，分析与审核两个 bot 才是草稿（派发拒绝的原因码按它区分）。 */
export const KEYCHAIN_DRAFT_REASON = "keychain-unavailable";

/** 用户新建的 bot：宿主生成并写进文件。 */
export function generateBotId(): string {
	return `bot-${randomBytes(8).toString("hex")}`;
}

/**
 * 旧的没有 id 的用户级 / 项目级定义：由来源与文件名确定性地推出 id（项目级再带上项目根）。
 * 不改用户的文件；同一份文件重启后 id 不变，改 `name:` 不影响 id。
 */
export function legacyBotId(source: BotSource, path: string, projectRoot?: string): string {
	const scope = source === "project" && projectRoot ? `project:${resolve(projectRoot)}` : source;
	const digest = createHash("sha256")
		.update(`${scope}\0${basename(path)}`)
		.digest("hex");
	return `legacy-${digest.slice(0, 16)}`;
}

/** 定义文件内容摘要：确认记录与名册都用它。 */
export function definitionDigest(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

/** 随包定义的清单摘要：换行统一成 LF 再算（检出时的换行转换不影响核对）。 */
export function bundledDigest(content: string): string {
	return definitionDigest(content.replace(/\r\n/g, "\n"));
}
