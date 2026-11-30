import type { PermissionAnswer, PermissionRequest } from "@drone/shared";
import { useT } from "../../i18n";
import { Button } from "../ui/Button";
import { Tooltip } from "../ui/Tooltip";

const KBD = "ml-2 rounded bg-hover px-1 py-0.5 text-[11px] text-ink-faint";

/**
 * 审批坞的按钮行（自 ApprovalDock 原样移出）。bot 定义确认只给「不用」和「确认并使用（本次打开期间）」：
 * 「本项目总是允许」「本次任务全部允许」对它不成立（宿主每次启动都要再确认），也不标回车快捷键。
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
			{request.suggestDir && (
				<Tooltip label={t("permission.allowDirHint", { dir: request.suggestDir })}>
					<Button onClick={() => onRespond("allowDir")}>
						{t("permission.allowDir")}
						<kbd className={KBD}>D</kbd>
					</Button>
				</Tooltip>
			)}
			<Button onClick={() => onRespond("allowAlways")}>
				{t("permission.allowAlways")}
				<kbd className={KBD}>A</kbd>
			</Button>
			<Tooltip label={t("permission.allowRunHint")}>
				<Button onClick={() => onRespond("allowRun")} data-testid="permission-allow-run">
					{t("permission.allowRun")}
					<kbd className={KBD}>T</kbd>
				</Button>
			</Tooltip>
			<Button variant="primary" onClick={() => onRespond("allow")}>
				{t("permission.allowOnce")}
				<kbd className="ml-2 rounded bg-on-ink/15 px-1 py-0.5 text-xs text-on-ink/80">Enter</kbd>
			</Button>
		</div>
	);
}
