import { useT } from "../../i18n";
import type { CognitiveLayer } from "./types";
import type { KnView } from "./use-kn-view";

/** 页头：标题 + 说明，右侧【绑定/知识库设置】【体检与整理审核】【蚂蚁联动抽取】。 */
export function PageHead({ view }: { view: KnView }) {
	const t = useT();
	const unbound = view.vault.kind === "unconfigured";
	return (
		<header className="v2-kn-head">
			<div>
				<h1 className="v2-kn-h1">{t("memoryPage.v2.title")}</h1>
				<p className="v2-kn-sub">{t("memoryPage.v2.subtitle")}</p>
			</div>
			<div className="v2-kn-row">
				<button
					type="button"
					className={`v2-cap-btn is-round${unbound ? " is-primary" : ""}`}
					onClick={() => view.setVaultModal("bind")}
					data-testid="v2-kn-head-bind-btn"
				>
					{t(unbound ? "memoryPage.v2.vaultUi.bindBtn" : "memoryPage.v2.vaultUi.settingsBtn")}
				</button>
				<button
					type="button"
					className="v2-cap-btn is-round"
					onClick={() => view.setVaultModal("tidy")}
					data-testid="v2-kn-head-tidy-btn"
				>
					<span>{t("memoryPage.v2.vaultUi.tidyBtn")}</span>
					{view.pendingBadgeCount > 0 && (
						<span className="v2-kn-badge" data-testid="v2-kn-pending-badge">
							{view.pendingBadgeCount}
						</span>
					)}
				</button>
				<button
					type="button"
					className="v2-cap-btn is-round"
					onClick={() => void view.actions.antExtract(view.data.docs[0])}
				>
					{t("memoryPage.v2.antExtract")}
				</button>
			</div>
		</header>
	);
}

function VaultLabel({ view }: { view: KnView }) {
	const t = useT();
	const { vault } = view;
	const text =
		vault.kind === "ready"
			? vault.project
				? t("memoryPage.v2.vault.readyProject", {
						label: vault.label,
						project: vault.project,
						count: vault.noteCount,
					})
				: t("memoryPage.v2.vault.ready", { label: vault.label, count: vault.noteCount })
			: vault.kind === "error"
				? t("memoryPage.v2.vault.error", { message: vault.message })
				: t(`memoryPage.v2.vault.${vault.kind}`);
	return (
		<button
			type="button"
			className="v2-kn-vault v2-kn-vault-btn"
			data-state={vault.kind}
			onClick={() => view.setVaultModal("bind")}
			title={t("memoryPage.v2.vaultUi.switchVaultHint")}
			data-testid="v2-kn-vault-pill"
		>
			<span role="status" data-state={vault.kind}>
				{text}
			</span>
			<span className="v2-kn-vault-cta">
				{t(
					vault.kind === "unconfigured"
						? "memoryPage.v2.vaultUi.pillBind"
						: "memoryPage.v2.vaultUi.pillSwitch",
				)}
			</span>
		</button>
	);
}

const LAYERS: readonly CognitiveLayer[] = ["knowledge", "wiki", "memory"];

function LayerTabs({ view }: { view: KnView }) {
	const t = useT();
	const counts: Record<CognitiveLayer, number> = {
		knowledge: view.data.docs.length,
		wiki: view.data.nodes.length,
		memory: view.memory.total,
	};
	return (
		<div className="v2-kn-pills" role="tablist" aria-label={t("memoryPage.v2.layersLabel")}>
			{LAYERS.map((layer) => (
				<button
					key={layer}
					type="button"
					role="tab"
					aria-selected={view.nav.layer === layer}
					className={view.nav.layer === layer ? "is-on" : ""}
					onClick={() => view.actions.switchLayer(layer)}
				>
					<span>{t(`memoryPage.v2.layer.${layer}`)}</span>
					<span className="v2-kn-num">{counts[layer]}</span>
				</button>
			))}
		</div>
	);
}

function SearchIcon() {
	return (
		<svg
			width="13"
			height="13"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.8"
			strokeLinecap="round"
			className="v2-kn-search-icon"
			aria-hidden="true"
		>
			<circle cx="11" cy="11" r="7" />
			<line x1="20" y1="20" x2="16.65" y2="16.65" />
		</svg>
	);
}

/** 三层切换 + 研究项目（示例）+ 搜索，底部 1px 细线。 */
export function LayerToolbar({ view }: { view: KnView }) {
	const t = useT();
	return (
		<div className="v2-kn-toolbar">
			<div className="v2-kn-row">
				<LayerTabs view={view} />
				{/* 知识库 / Wiki 的来源：当前绑定的 Vault（记忆层用当前项目，写在各节标题里） */}
				{view.nav.layer !== "memory" && <VaultLabel view={view} />}
			</div>
			<div className="v2-kn-search">
				<SearchIcon />
				<input
					type="search"
					aria-label={t("memoryPage.v2.search")}
					value={view.nav.query}
					onChange={(e) => view.patch({ query: e.target.value })}
					placeholder={t("memoryPage.v2.search")}
				/>
			</div>
		</div>
	);
}
