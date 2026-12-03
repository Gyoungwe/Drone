import type { PackageSourcePreview } from "@drone/shared";
import { getPi } from "../../api";
import { EditorialModal, type EditorialModalAction } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { Segmented, StreamBar } from "../settings/parts";
import { type PluginSource, usePluginInstall } from "./plugin-install";

const SOURCES: readonly PluginSource[] = ["npm", "git", "local"];

const PLACEHOLDER: Record<PluginSource, string> = {
	npm: "npm:@scope/pi-extension",
	git: "https://github.com/org/pi-extension.git",
	local: "/Users/me/lab/pi-extension",
};

function Fact({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
	return (
		<div className="v2-cap-fact">
			<span>{label}</span>
			<span className={mono ? "v2-cap-mono" : undefined}>{value}</span>
		</div>
	);
}

const listOrNone = (items: readonly string[], none: string) => (items.length ? items.join(" · ") : none);

/** 安装前核对：包名与版本、会运行的扩展、技能、要装的依赖、文件量、git 提交或本地内容哈希、同名冲突。 */
function PluginPreview({ preview }: { preview: PackageSourcePreview }) {
	const t = useT();
	const none = t("skillsConnections.v2.plugin.none");
	const kb = Math.max(1, Math.round(preview.bytes / 1024));
	return (
		<div className="v2-cap-facts" data-testid="v2-plugin-preview">
			<Fact
				label={t("skillsConnections.v2.url.name")}
				value={preview.version ? `${preview.packageName} · ${preview.version}` : preview.packageName}
			/>
			{preview.description && (
				<Fact label={t("skillsConnections.v2.url.description")} value={preview.description} />
			)}
			<Fact label={t("skillsConnections.v2.plugin.resolved")} value={preview.source} mono />
			<Fact
				label={t("skillsConnections.v2.plugin.extensions")}
				value={listOrNone(preview.extensions, none)}
				mono
			/>
			<Fact label={t("skillsConnections.v2.plugin.skills")} value={listOrNone(preview.skills, none)} mono />
			<Fact
				label={t("skillsConnections.v2.plugin.dependencies")}
				value={listOrNone(preview.dependencies, none)}
				mono
			/>
			<Fact
				label={t("skillsConnections.v2.plugin.files")}
				value={t("skillsConnections.v2.plugin.filesValue", { files: preview.files, kb })}
			/>
			{preview.commit ? (
				<Fact label={t("skillsConnections.v2.plugin.commit")} value={preview.commit} mono />
			) : (
				<Fact label="SHA-256" value={preview.contentSha256} mono />
			)}
			{preview.conflict && (
				<p className="v2-cap-error">
					{t("skillsConnections.v2.plugin.conflict", {
						source: preview.conflict.source,
						scope: preview.conflict.scope,
					})}
				</p>
			)}
		</div>
	);
}

function SpecFields({ flow }: { flow: ReturnType<typeof usePluginInstall> }) {
	const t = useT();
	const browse = async (kind: "file" | "directory") => {
		const path = await getPi().pickPath(kind);
		if (path) flow.setSpec(path);
	};
	return (
		<>
			<label className="v2-cap-label">
				<span>{t(`skillsConnections.v2.plugin.specLabel.${flow.source}`)}</span>
				<input
					className="v2-cap-field"
					value={flow.spec}
					placeholder={PLACEHOLDER[flow.source]}
					onChange={(e) => flow.setSpec(e.target.value)}
				/>
			</label>
			{flow.source === "local" && (
				<span className="v2-cap-browse">
					<button type="button" className="v2-cap-btn is-small" onClick={() => void browse("file")}>
						{t("skillsConnections.v2.plugin.browseFile")}
					</button>
					<button type="button" className="v2-cap-btn is-small" onClick={() => void browse("directory")}>
						{t("skillsConnections.v2.plugin.browse")}
					</button>
				</span>
			)}
			{flow.source === "git" && (
				<label className="v2-cap-label">
					<span>{t("skillsConnections.v2.plugin.ref")}</span>
					<input
						className="v2-cap-field"
						value={flow.ref}
						placeholder="main"
						onChange={(e) => flow.setRef(e.target.value)}
					/>
				</label>
			)}
		</>
	);
}

/** 「添加插件」：来源分段（npm 包 / Git 仓库 / 本地扩展：.ts 文件或目录）→ 填说明符 →（Git / 本地先读取核对）→ 安装。 */
export function AddPluginModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
	const t = useT();
	const flow = usePluginInstall(onDone);
	const empty = !flow.spec.trim();
	const primary: EditorialModalAction = flow.ready
		? {
				label: flow.busy
					? t("skillsConnections.v2.plugin.installing")
					: t("skillsConnections.v2.plugin.install"),
				variant: "primary",
				disabled: flow.busy || empty || flow.conflict !== null,
				onClick: () => void flow.confirm(),
			}
		: {
				label: flow.busy ? t("skillsConnections.v2.url.reading") : t("skillsConnections.v2.url.read"),
				variant: "primary",
				disabled: flow.busy || empty,
				onClick: () => void flow.read(),
			};
	return (
		<EditorialModal
			open
			size="md"
			title={t("skillsConnections.v2.plugin.title")}
			subtitle={t("skillsConnections.v2.plugin.subtitle")}
			onClose={onClose}
			testId="v2-plugin-modal"
			actions={[{ label: t("common.cancel"), variant: "secondary", onClick: onClose }, primary]}
		>
			<div className="v2-cap-form">
				<div className="v2-cap-form-row">
					<span>{t("skillsConnections.v2.plugin.source")}</span>
					<Segmented
						value={flow.source}
						label={t("skillsConnections.v2.plugin.source")}
						options={SOURCES.map((value) => ({
							value,
							label: t(`skillsConnections.v2.plugin.sources.${value}`),
						}))}
						onChange={flow.setSource}
					/>
				</div>
				<SpecFields flow={flow} />
				<StreamBar active={flow.busy} />
				{flow.npmPreview && (
					<div className="v2-cap-facts" data-testid="v2-plugin-preview">
						<Fact
							label={t("skillsConnections.v2.url.name")}
							value={`${flow.npmPreview.packageName} · ${flow.npmPreview.version}`}
						/>
						<Fact label={t("skillsConnections.v2.plugin.resolved")} value={flow.npmPreview.source} mono />
					</div>
				)}
				{flow.preview && <PluginPreview preview={flow.preview} />}
				{flow.ready && <p className="v2-cap-note">{t("skillsConnections.v2.plugin.inProcess")}</p>}
				{flow.error && <p className="v2-cap-error">{flow.error}</p>}
			</div>
		</EditorialModal>
	);
}
