import type { PermissionAnswer, PermissionRequest } from "@drone/shared";
import { useT } from "../../i18n";
import { Button } from "../ui/Button";
import { PromptKbd } from "../ui/PromptCard";
import { Tooltip } from "../ui/Tooltip";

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
			<>
				<Button size="sm" variant="secondary" onClick={() => onRespond("deny")}>
					{t("bots.dock.deny")}
					<PromptKbd>Esc</PromptKbd>
				</Button>
				<Button size="sm" variant="primary" onClick={() => onRespond("allow")}>
					{t("bots.dock.allow")}
				</Button>
			</>
		);
	return (
		<>
			{onViewRun && (
				<Button
					size="sm"
					variant="ghost"
					className="mr-auto"
					onClick={onViewRun}
					data-testid="approval-view-run"
				>
					{t("permission.viewRun")}
				</Button>
			)}
			<Button size="sm" variant="secondary" onClick={() => onRespond("deny")}>
				{t("permission.deny")}
				<PromptKbd>Esc</PromptKbd>
			</Button>
			{!request.sessionOnly && (
				<Tooltip label={t("permission.allowAlwaysHint")}>
					<Button
						size="sm"
						variant="secondary"
						onClick={() => onRespond("allowAlways")}
						data-testid="permission-allow-always"
					>
						{t("permission.allowAlways")}
						<PromptKbd>A</PromptKbd>
					</Button>
				</Tooltip>
			)}
			<Tooltip label={t("permission.allowSessionHint")}>
				<Button
					size="sm"
					variant="secondary"
					onClick={() => onRespond("allowSession")}
					data-testid="permission-allow-session"
				>
					{t("permission.allowSession")}
					<PromptKbd>S</PromptKbd>
				</Button>
			</Tooltip>
			<Button size="sm" variant="primary" onClick={() => onRespond("allow")}>
				{t("permission.allowOnce")}
				<PromptKbd inverted>Enter</PromptKbd>
			</Button>
		</>
	);
}
