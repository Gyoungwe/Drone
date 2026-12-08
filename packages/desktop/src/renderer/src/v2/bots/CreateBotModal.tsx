import { useState } from "react";
import { BotAvatar } from "../../components/bots/BotAvatar";
import { BOT_AVATAR_KINDS, type BotAvatarKind } from "../../components/bots/insect-art";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";

export interface NewBotInput {
	name: string;
	description: string;
	avatar: BotAvatarKind;
	prompt: string;
}

/** 新建自定义 Bot（弹窗卡片模板）：选形象（insect-art）、名称、职责；正文按模板起一份 soul.md 草稿。 */
export function CreateBotModal({
	busy,
	onClose,
	onCreate,
}: {
	busy: boolean;
	onClose: () => void;
	onCreate: (input: NewBotInput) => void;
}) {
	const t = useT();
	const [avatar, setAvatar] = useState<BotAvatarKind>("bee");
	const [name, setName] = useState("");
	const [role, setRole] = useState("");
	const valid = name.trim().length > 0;
	const submit = () => {
		if (!valid || busy) return;
		const trimmed = { name: name.trim(), role: role.trim() };
		onCreate({
			name: trimmed.name,
			description: trimmed.role,
			avatar,
			prompt: t("bots.v2.soulDraft", { name: trimmed.name, role: trimmed.role || trimmed.name }),
		});
	};
	return (
		<EditorialModal
			open
			title={t("bots.v2.createTitle")}
			subtitle={t("bots.v2.createSubtitle")}
			onClose={onClose}
			onSubmit={submit}
			actions={[
				{ label: t("common.cancel"), variant: "secondary", onClick: onClose },
				{
					label: t("bots.v2.createButton"),
					variant: "primary",
					type: "submit",
					disabled: !valid || busy,
					onClick: submit,
				},
			]}
		>
			<div className="v2-bot-form">
				<span className="v2-bot-form-label">{t("bots.v2.createAvatar")}</span>
				<div className="v2-bot-avatars">
					{BOT_AVATAR_KINDS.map((kind) => (
						<button
							key={kind}
							type="button"
							aria-pressed={avatar === kind}
							aria-label={kind}
							className={avatar === kind ? "is-active" : ""}
							onClick={() => setAvatar(kind)}
						>
							<BotAvatar kind={kind} size={40} />
						</button>
					))}
				</div>
				<label className="v2-bot-form-label" htmlFor="v2-bot-new-name">
					{t("bots.v2.nameLabel")}
				</label>
				<input
					id="v2-bot-new-name"
					className="v2-bot-input is-full"
					required
					aria-required="true"
					placeholder={t("bots.v2.namePlaceholder")}
					value={name}
					onChange={(e) => setName(e.target.value)}
				/>
				<label className="v2-bot-form-label" htmlFor="v2-bot-new-role">
					{t("bots.v2.roleLabel")}
				</label>
				<input
					id="v2-bot-new-role"
					className="v2-bot-input is-full"
					placeholder={t("bots.v2.rolePlaceholder")}
					value={role}
					onChange={(e) => setRole(e.target.value)}
				/>
			</div>
		</EditorialModal>
	);
}
