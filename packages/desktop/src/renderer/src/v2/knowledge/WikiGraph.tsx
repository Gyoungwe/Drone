import { useT } from "../../i18n";
import { ArrowDefs, GraphEdges, GraphNodes } from "./GraphSvg";
import { GRAPH_H, GRAPH_W, IDENTITY_CAMERA } from "./geometry";
import { onCanvasPointerDown, onCanvasPointerMove } from "./graph-pointer";
import type { KnView } from "./use-kn-view";
import { usePointerRelease, useSpringLoop, useWheelZoom } from "./use-spring-loop";

/** 交互图谱：点阵画布 + 左上浮动工具（新建关联 / 聚焦重排 / 弹性物理 / 新词条）+ 左下操作提示 + 右下缩放。 */

function GraphHud({ view }: { view: KnView }) {
	const t = useT();
	const { nav, actions } = view;
	return (
		<div className="v2-kn-hud">
			<button
				type="button"
				className="v2-kn-hud-btn"
				data-on={nav.linkMode || undefined}
				onClick={actions.toggleLinkMode}
			>
				{t(nav.linkMode ? "memoryPage.v2.wiki.linking" : "memoryPage.v2.wiki.link")}
			</button>
			<button type="button" className="v2-kn-hud-btn" onClick={() => actions.radialFocus(nav.selectedWikiId)}>
				{t("memoryPage.v2.wiki.focus")}
			</button>
			<button
				type="button"
				className="v2-kn-hud-btn"
				data-on={nav.physicsOn || undefined}
				onClick={actions.togglePhysics}
			>
				{t(nav.physicsOn ? "memoryPage.v2.wiki.physicsOn" : "memoryPage.v2.wiki.physicsOff")}
			</button>
			<button type="button" className="v2-kn-hud-btn" onClick={actions.addNode}>
				{t("memoryPage.v2.wiki.addNode")}
			</button>
			{(view.derived.hiddenGraphCount > 0 || nav.wikiExpandAll) && (
				<button
					type="button"
					className="v2-kn-hud-btn"
					data-on={nav.wikiExpandAll || undefined}
					onClick={() => view.patch((n) => ({ wikiExpandAll: !n.wikiExpandAll }))}
				>
					{nav.wikiExpandAll
						? t("memoryPage.v2.wiki.focusNeighborhood")
						: t("memoryPage.v2.wiki.expandAll", { count: view.derived.hiddenGraphCount })}
				</button>
			)}
		</div>
	);
}

function ZoomHud({ view }: { view: KnView }) {
	const t = useT();
	const { actions } = view;
	return (
		<div className="v2-kn-zoom">
			<button type="button" title={t("memoryPage.v2.wiki.zoomOut")} onClick={() => actions.zoomBy(0.85)}>
				−
			</button>
			<span className="v2-kn-zoom-value">{Math.round(view.cam.scale * 100)}%</span>
			<button type="button" title={t("memoryPage.v2.wiki.zoomIn")} onClick={() => actions.zoomBy(1.18)}>
				+
			</button>
			<button
				type="button"
				className="is-text"
				title={t("memoryPage.v2.wiki.resetTitle")}
				onClick={() => view.physics.setCam(IDENTITY_CAMERA)}
			>
				{t("memoryPage.v2.wiki.reset")}
			</button>
		</div>
	);
}

function GraphCanvas({ view }: { view: KnView }) {
	const t = useT();
	const { physics, cam } = view;
	useSpringLoop(physics);
	usePointerRelease(physics);
	useWheelZoom(physics);
	return (
		<svg
			ref={physics.svgRef}
			viewBox={`0 0 ${GRAPH_W} ${GRAPH_H}`}
			fill="none"
			role="img"
			aria-label={t("memoryPage.v2.wiki.canvas")}
			className="v2-kn-svg"
			onPointerDown={(e) => onCanvasPointerDown(view, e)}
			onPointerMove={(e) => onCanvasPointerMove(view, e)}
		>
			<ArrowDefs />
			<g transform={`translate(${cam.x.toFixed(1)}, ${cam.y.toFixed(1)}) scale(${cam.scale.toFixed(3)})`}>
				<GraphEdges view={view} />
				<g ref={physics.ripplesRef} />
				<path
					ref={physics.draftRef}
					d=""
					className="v2-kn-draft"
					style={{ display: view.nav.linkMode ? "block" : "none" }}
				/>
				<GraphNodes view={view} />
			</g>
		</svg>
	);
}

export function WikiGraph({ view }: { view: KnView }) {
	const t = useT();
	const { cam, nav, panning } = view;
	const grid = 24 * cam.scale;
	return (
		<div
			className="v2-kn-graph"
			data-cursor={nav.linkMode ? "link" : panning ? "grabbing" : "grab"}
			style={{
				backgroundSize: `${grid.toFixed(1)}px ${grid.toFixed(1)}px`,
				backgroundPosition: `${cam.x.toFixed(1)}px ${cam.y.toFixed(1)}px`,
			}}
		>
			<GraphHud view={view} />
			<GraphCanvas view={view} />
			<div className="v2-kn-graph-hint">{t("memoryPage.v2.wiki.hint")}</div>
			<ZoomHud view={view} />
		</div>
	);
}
