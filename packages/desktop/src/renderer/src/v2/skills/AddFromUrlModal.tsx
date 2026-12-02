import { EditorialModal, type EditorialModalAction } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { Select, StreamBar } from "../settings/parts";
import { type UrlKind, type UrlPreview, useUrlInstall } from "./url-install";

const KINDS: readonly UrlKind[] = ["skill", "skillRepo", "mcp"];

const PLACEHOLDER: Record<UrlKind, string> = {
	skill: "https://raw.githubusercontent.com/org/repo/main/skills/name/SKILL.md",
	skillRepo: "https://github.com/org/skills.git",
	mcp: "https://example.org/mcp/server.json",
};

function Fact({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
	return (
		<div className="v2-cap-fact">
			<span>{label}</span>
			<span className={mono ? "v2-cap-mono" : undefined}>{value}</span>
		</div>
	);
}

/** 预览核对：技能看名称 / 说明 / 实际地址 / SHA-256；MCP 看完整启动命令或地址、SHA-256 与同名冲突。 */
function PreviewFacts({ preview }: { preview: UrlPreview }) {
	const t = useT();
	if (preview.kind === "skill") {
		const { data } = preview;
		return (
			<div className="v2-cap-facts" data-testid="v2-url-preview">
				<Fact label={t("skillsConnections.v2.url.name")} value={data.name} />
				<Fact label={t("skillsConnections.v2.url.description")} value={data.description} />
				<Fact label={t("skillsConnections.v2.url.finalUrl")} value={data.finalUrl} mono />
				<Fact label="SHA-256" value={data.sha256} mono />
			</div>
		);
	}
	const { server, finalUrl, sha256, conflict } = preview.data;
	const launch =
		server.transport === "stdio" ? [server.command, ...(server.args ?? [])].join(" ") : (server.url ?? "");
	return (
		<div className="v2-cap-facts" data-testid="v2-url-preview">
			<Fact label={t("skillsConnections.v2.url.name")} value={server.name} />
			{server.description && (
				<Fact label={t("skillsConnections.v2.url.description")} value={server.description} />
			)}
			<Fact
				label={t(
					server.transport === "stdio"
						? "skillsConnections.v2.url.command"
						: "skillsConnections.v2.url.address",
				)}
				value={launch}
				mono
			/>
			<Fact label={t("skillsConnections.v2.url.finalUrl")} value={finalUrl} mono />
			<Fact label="SHA-256" value={sha256} mono />
			{conflict && <p className="v2-cap-error">{t("skillsConnections.v2.url.conflict")}</p>}
		</div>
	);
}

/** 「从 URL 添加」：选去向 → 填链接（技能填许可协议）→ 读取并核对 → 添加至宿主库。 */
export function AddFromUrlModal({
	onClose,
	onDone,
}: {
	onClose: () => void;
	onDone: (kind: UrlKind) => void;
}) {
	const t = useT();
	const flow = useUrlInstall(onDone);
	const { draft } = flow;
	const confirmLabel = flow.busy
		? t("skillsConnections.v2.url.working")
		: t("skillsConnections.v2.url.confirm");
	const primary: EditorialModalAction = flow.ready
		? {
				label: confirmLabel,
				variant: "primary",
				disabled: flow.busy || flow.needsLicense || flow.conflict || !draft.url.trim(),
				onClick: () => void flow.confirm(),
			}
		: {
				label: flow.busy ? t("skillsConnections.v2.url.reading") : t("skillsConnections.v2.url.read"),
				variant: "primary",
				disabled: flow.busy || !draft.url.trim(),
				onClick: () => void flow.read(),
			};
	return (
		<EditorialModal
			open
			size="md"
			title={t("skillsConnections.v2.addFromUrl")}
			subtitle={t("skillsConnections.v2.url.subtitle")}
			onClose={onClose}
			testId="v2-url-modal"
			actions={[{ label: t("common.cancel"), variant: "secondary", onClick: onClose }, primary]}
		>
			<div className="v2-cap-form">
				<div className="v2-cap-form-row">
					<span>{t("skillsConnections.v2.url.kind")}</span>
					<Select
						value={draft.kind}
						label={t("skillsConnections.v2.url.kind")}
						options={KINDS.map((kind) => ({
							value: kind,
							label: t(`skillsConnections.v2.url.kinds.${kind}`),
						}))}
						onChange={(value) => flow.edit({ kind: KINDS.find((kind) => kind === value) ?? "skill" })}
					/>
				</div>
				<label className="v2-cap-label">
					<span>{t("skillsConnections.v2.url.link")}</span>
					<input
						className="v2-cap-field"
						value={draft.url}
						placeholder={PLACEHOLDER[draft.kind]}
						onChange={(e) => flow.edit({ url: e.target.value })}
					/>
				</label>
				{draft.kind !== "mcp" && (
					<label className="v2-cap-label">
						<span>{t("skillsConnections.v2.url.license")}</span>
						<input
							className="v2-cap-field is-plain"
							value={draft.license}
							placeholder={t("skillsConnections.v2.url.licenseHint")}
							onChange={(e) => flow.edit({ license: e.target.value })}
						/>
					</label>
				)}
				<StreamBar active={flow.busy} />
				{flow.preview && <PreviewFacts preview={flow.preview} />}
				{flow.error && <p className="v2-cap-error">{flow.error}</p>}
			</div>
		</EditorialModal>
	);
}
