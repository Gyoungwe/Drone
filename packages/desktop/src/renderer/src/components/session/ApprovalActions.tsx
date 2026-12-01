import type { PermissionAnswer, PermissionRequest } from "@drone/shared";
import { useT } from "../../i18n";
import { Button } from "../ui/Button";
import { Tooltip } from "../ui/Tooltip";

const KBD = "ml-2 rounded bg-hover px-1 py-0.5 text-[11px] text-ink-faint";

/**
 * 审批坞的按钮行：拒绝 + 三种记法（只这一次 / 本会话 / 本项目总是；不可逆命令等 sessionOnly 请求没有「本项目总是」）。
 * bot 定义确认只给「不用」和「确认并使用（本次打开期间）」：记法对它不成立（宿主每次启动都要再确认），也不标回车快捷键。
 */
export function ApprovalActions({
	request,
	botConfirm,
	onRespond,
	onViewRun,
}: {
	request: PermissionRequest;
	botConfirm: boolean;
	onRespond: (answer: PermissionAnswer) => void;
	onViewRun?: () => void;
}) {
	const t = useT();
	if (botConfirm)
		return (
			<div className="mt-2 flex flex-wrap items-center justify-end gap-2">
				<Button onClick={() => onRespond("deny")}>
					{t("bots.dock.deny")}
					<kbd className={KBD}>Esc</kbd>
				</Button>
				<Button variant="primary" onClick={() => onRespond("allow")}>
					{t("bots.dock.allow")}
				</Button>
			</div>
		);
	return (
		<div className="mt-2 flex flex-wrap items-center justify-end gap-2">
			{onViewRun && (
				<Button className="mr-auto" onClick={onViewRun} data-testid="approval-view-run">
					{t("permission.viewRun")}
				</Button>
			)}
			<Button onClick={() => onRespond("deny")}>
				{t("permission.deny")}
				<kbd className={KBD}>Esc</kbd>
			</Button>
			{!request.sessionOnly && (
				<Tooltip label={t("permission.allowAlwaysHint")}>
					<Button onClick={() => onRespond("allowAlways")} data-testid="permission-allow-always">
						{t("permission.allowAlways")}
						<kbd className={KBD}>A</kbd>
					</Button>
				</Tooltip>
			)}
			<Tooltip label={t("permission.allowSessionHint")}>
				<Button onClick={() => onRespond("allowSession")} data-testid="permission-allow-session">
					{t("permission.allowSession")}
					<kbd className={KBD}>S</kbd>
				</Button>
			</Tooltip>
			<Button variant="primary" onClick={() => onRespond("allow")}>
				{t("permission.allowOnce")}
				<kbd className="ml-2 rounded bg-on-ink/15 px-1 py-0.5 text-xs text-on-ink/80">Enter</kbd>
			</Button>
		</div>
	);
}
