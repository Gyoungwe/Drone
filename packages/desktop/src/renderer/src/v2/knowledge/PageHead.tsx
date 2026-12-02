import { useT } from "../../i18n";
import { SAMPLE_PROJECTS } from "./sample-docs";
import type { CognitiveLayer } from "./types";
import type { KnView } from "./use-kn-view";

/** 页头：标题 + 说明，右侧「蚂蚁联动抽取」与主按钮「+ 导入资料」。 */
export function PageHead({ view }: { view: KnView }) {
	const t = useT();
	return (
		<header className="v2-kn-head">
			<div>
				<h1 className="v2-kn-h1">{t("memoryPage.v2.title")}</h1>
				<p className="v2-kn-sub">{t("memoryPage.v2.subtitle")}</p>
			</div>
			<div className="v2-kn-row">
				<button
					type="button"
					className="v2-cap-btn is-round"
					onClick={() => view.actions.antExtract(view.data.docs[0])}
				>
					{t("memoryPage.v2.antExtract")}
				</button>
				<button type="button" className="v2-cap-btn is-primary is-round" onClick={view.actions.importDoc}>
					{t("memoryPage.v2.importDoc")}
				</button>
			</div>
		</header>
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
				{/* 示例项目只属于示例的知识库 / Wiki；记忆层用当前会话的真实项目（写在各节标题里） */}
				{view.nav.layer !== "memory" && (
					<select
						aria-label={t("memoryPage.v2.projectLabel")}
						className="v2-kn-select"
						value={view.nav.project}
						onChange={(e) => view.patch({ project: e.target.value })}
					>
						{SAMPLE_PROJECTS.map((p) => (
							<option key={p} value={p}>
								{t("memoryPage.v2.projectOption", { name: p })}
							</option>
						))}
					</select>
				)}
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
