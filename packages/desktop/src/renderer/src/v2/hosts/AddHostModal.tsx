import type { ComputeSshConfigHost } from "@drone/shared";
import { type Dispatch, type SetStateAction, useEffect, useState } from "react";
import { getPi } from "../../api";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { V2Button } from "../primitives";
import { Segmented, StreamBar } from "../settings/parts";
import { EMPTY_HOST_FORM, type HostForm, hostInputFromForm } from "./host-model";

type TextField = Exclude<keyof HostForm, "kind">;

/** 本机 ~/.ssh/config 里的主机：一键填表（只读配置索引，不读私钥内容） */
function useSshConfigHosts(): ComputeSshConfigHost[] {
	const [hosts, setHosts] = useState<ComputeSshConfigHost[]>([]);
	useEffect(() => {
		getPi()
			.listSshConfig()
			.then((list) => setHosts(Array.isArray(list) ? list : []))
			.catch(() => setHosts([]));
	}, []);
	return hosts;
}

const formFromSshConfig = (entry: ComputeSshConfigHost): HostForm => ({
	...EMPTY_HOST_FORM,
	displayName: entry.alias,
	address: entry.hostname ?? entry.alias,
	port: String(entry.port ?? 22),
	user: entry.user ?? "",
	identityFile: entry.identityFiles[0] ?? "",
});

function Field({
	id,
	label,
	value,
	placeholder,
	mono,
	onChange,
}: {
	id: string;
	label: string;
	value: string;
	placeholder?: string;
	mono?: boolean;
	onChange: (value: string) => void;
}) {
	return (
		<div className="v2-host-field">
			<label className="v2-bot-form-label" htmlFor={id}>
				{label}
			</label>
			<input
				id={id}
				className={`v2-bot-input is-full${mono ? " v2-host-mono" : ""}`}
				value={value}
				placeholder={placeholder}
				onChange={(e) => onChange(e.target.value)}
			/>
		</div>
	);
}

/** 主机类型（SSH 服务器 / 调度集群）+ 从 ~/.ssh/config 一键带入 */
function HostSourceFields({
	form,
	setForm,
}: {
	form: HostForm;
	setForm: Dispatch<SetStateAction<HostForm>>;
}) {
	const t = useT();
	const sshHosts = useSshConfigHosts();
	return (
		<>
			<div className="v2-host-kind">
				<span className="v2-bot-form-label">{t("panel.compute.v2.kindLabel")}</span>
				<Segmented
					label={t("panel.compute.v2.kindLabel")}
					value={form.kind}
					options={[
						{ value: "ssh", label: t("panel.compute.v2.sshKind") },
						{ value: "scheduler", label: t("panel.compute.v2.schedulerKind") },
					]}
					onChange={(kind) => setForm((prev) => ({ ...prev, kind }))}
				/>
			</div>
			{sshHosts.length > 0 && (
				<div className="v2-host-sshconfig">
					<span className="v2-bot-form-label">{t("panel.compute.v2.fromSshConfig")}</span>
					<div>
						{sshHosts.slice(0, 8).map((entry) => (
							<button key={entry.alias} type="button" onClick={() => setForm(formFromSshConfig(entry))}>
								{entry.alias}
							</button>
						))}
					</div>
				</div>
			)}
		</>
	);
}

/** 登录用户 + 密钥文件路径（只记路径，不读私钥） */
function HostCredentialFields({
	form,
	set,
}: {
	form: HostForm;
	set: (key: TextField) => (value: string) => void;
}) {
	const t = useT();
	const pickKey = async () => {
		const path = await getPi().pickPath("file");
		if (path) set("identityFile")(path);
	};
	return (
		<div className="v2-host-grid">
			<Field
				id="v2-host-user"
				label={t("panel.compute.v2.userLabel")}
				value={form.user}
				mono
				onChange={set("user")}
			/>
			<div className="v2-host-key">
				<Field
					id="v2-host-key"
					label={t("panel.compute.v2.keyLabel")}
					value={form.identityFile}
					placeholder={t("panel.compute.v2.keyPlaceholder")}
					mono
					onChange={set("identityFile")}
				/>
				<V2Button size="sm" onClick={() => void pickKey()}>
					{t("panel.compute.v2.pickKey")}
				</V2Button>
			</div>
		</div>
	);
}

/**
 * 添加远程算力主机（弹窗卡片模板）：SSH 服务器 / 调度集群，填地址、端口、用户、密钥文件路径与工作区；
 * 「测试并添加」= saveHost 后立即 probeHost（由 onSubmit 完成）。不收密码，不读私钥。
 */
export function AddHostModal({
	busy,
	onClose,
	onSubmit,
}: {
	busy: boolean;
	onClose: () => void;
	onSubmit: (form: HostForm) => void;
}) {
	const t = useT();
	const [form, setForm] = useState<HostForm>(EMPTY_HOST_FORM);
	const set = (key: TextField) => (value: string) => setForm((prev) => ({ ...prev, [key]: value }));
	const valid = hostInputFromForm(form) !== null;
	const submit = () => {
		if (valid && !busy) onSubmit(form);
	};
	return (
		<EditorialModal
			open
			title={t("panel.compute.v2.addTitle")}
			subtitle={t("panel.compute.v2.addSubtitle")}
			onClose={onClose}
			onSubmit={submit}
			footerHint={t("panel.compute.v2.credentialNote")}
			actions={[
				{ label: t("common.cancel"), variant: "secondary", onClick: onClose, disabled: busy },
				{
					label: busy ? t("panel.compute.v2.adding") : t("panel.compute.v2.testAndAdd"),
					variant: "primary",
					type: "submit",
					disabled: !valid || busy,
					onClick: submit,
				},
			]}
		>
			<div className="v2-bot-form" data-testid="v2-host-add-form">
				<HostSourceFields form={form} setForm={setForm} />
				<Field
					id="v2-host-name"
					label={t("panel.compute.v2.nameLabel")}
					value={form.displayName}
					placeholder={t("panel.compute.v2.namePlaceholder")}
					onChange={set("displayName")}
				/>
				<div className="v2-host-grid is-addr">
					<Field
						id="v2-host-addr"
						label={t("panel.compute.v2.addressLabel")}
						value={form.address}
						placeholder={t("panel.compute.v2.addressPlaceholder")}
						mono
						onChange={set("address")}
					/>
					<Field
						id="v2-host-port"
						label={t("panel.compute.v2.portLabel")}
						value={form.port}
						mono
						onChange={set("port")}
					/>
				</div>
				<HostCredentialFields form={form} set={set} />
				<Field
					id="v2-host-ws"
					label={t("panel.compute.v2.workspaceLabel")}
					value={form.workspaceRoot}
					placeholder={t("panel.compute.v2.workspacePlaceholder")}
					mono
					onChange={set("workspaceRoot")}
				/>
				<StreamBar active={busy} />
			</div>
		</EditorialModal>
	);
}
