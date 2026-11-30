import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { BotPromptPreview } from "../bots/BotPromptPreview";
import type { BotConfirmTarget } from "./bot-confirm";

type Preview =
	| { state: "loading" }
	| { state: "ready"; prompt: string }
	| { state: "changed" }
	| { state: "unavailable"; reason: string };

/** 按路径在名册里找到这份定义，读正文；摘要和确认请求里的不一致就不显示正文（那不是要确认的内容）。 */
async function loadPreview(
	target: BotConfirmTarget,
	cwd: string | undefined,
	missing: string,
): Promise<Preview> {
	if (!target.path || !target.digest) return { state: "unavailable", reason: missing };
	const scope = cwd ? { cwd } : {};
	const entry = (await getPi().listBots(scope)).find(
		(bot) => bot.path === target.path && bot.source !== "builtin",
	);
	if (!entry) return { state: "unavailable", reason: missing };
	const detail = await getPi().getBot({ id: entry.id, ...scope });
	if (!detail) return { state: "unavailable", reason: missing };
	return detail.digest === target.digest ? { state: "ready", prompt: detail.prompt } : { state: "changed" };
}

/**
 * 审批坞里 bot 定义确认的正文预览：一句提醒（不是 Drone 自带的，可能是助手写的）+ 岗位说明正文（纯文本）。
 * 「来源」等行仍是宿主写的确认文本，正文另起一块显示，伪造不到上面去。
 */
export function BotConfirmPreview({ sessionId, path, digest }: { sessionId: string } & BotConfirmTarget) {
	const t = useT();
	const cwd = useSessionsStore((s) => s.sessions.find((session) => session.sessionId === sessionId)?.cwd);
	const [preview, setPreview] = useState<Preview>({ state: "loading" });
	useEffect(() => {
		let cancelled = false;
		setPreview({ state: "loading" });
		loadPreview({ path, digest }, cwd ?? undefined, t("bots.preview.missing"))
			.catch(
				(err): Preview => ({
					state: "unavailable",
					reason: err instanceof Error ? err.message : String(err),
				}),
			)
			.then((next) => !cancelled && setPreview(next));
		return () => {
			cancelled = true;
		};
	}, [path, digest, cwd, t]);

	return (
		<div className="mt-2" data-testid="bot-confirm-preview">
			{preview.state === "ready" ? (
				<BotPromptPreview text={preview.prompt} warning={t("bots.approve.warning")} />
			) : (
				<p className="rounded-lg border border-warn/40 bg-warn/5 px-2 py-2 text-[12px] text-warn">
					{t("bots.approve.warning")}{" "}
					{preview.state === "loading"
						? t("bots.preview.loading")
						: preview.state === "changed"
							? t("bots.preview.changed")
							: t("bots.preview.unavailable", { reason: preview.reason })}
				</p>
			)}
			<p className="mt-2 text-[11px] text-ink-faint">{t("bots.approve.session")}</p>
			<p className="mt-0.5 text-[11px] text-ink-faint">{t("bots.dock.noEnter")}</p>
		</div>
	);
}
