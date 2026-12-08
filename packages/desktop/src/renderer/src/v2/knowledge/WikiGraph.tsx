import type { ReactNode } from "react";
import { useT } from "../../i18n";
import { Switch, V2Button } from "../primitives";
import { ArrowDefs, GraphEdges, GraphNodes } from "./GraphSvg";
import { GRAPH_H, GRAPH_W, IDENTITY_CAMERA } from "./geometry";
import { onCanvasPointerDown, onCanvasPointerMove } from "./graph-pointer";
import type { KnView } from "./use-kn-view";
import { usePointerRelease, useSpringLoop, useWheelZoom } from "./use-spring-loop";

/** 交互图谱：点阵画布 + 左上浮动工具（V2Button 8px + Switch 物理开关）+ 右上视图切换 + 空态引导 + 右下缩放。 */

const LEGEND = [
	{ key: "hub", dot: "hub" },
	{ key: "solid", dot: "ok" },
	{ key: "concept", dot: "accent" },
	{ key: "qc", dot: "warn" },
] as const;

function GraphHud({ view }: { view: KnView }) {
	const t = useT();
	const { nav, actions } = view;
	return (
		<div className="v2-kn-hud">
			<V2Button
				size="xs"
				variant={nav.linkMode ? "primary" : "secondary"}
				aria-pressed={nav.linkMode}
				onClick={actions.toggleLinkMode}
			>
				{t(nav.linkMode ? "memoryPage.v2.wiki.linking" : "memoryPage.v2.wiki.link")}
			</V2Button>
			<V2Button size="xs" variant="secondary" onClick={() => actions.radialFocus(nav.selectedWikiId)}>
				{t("memoryPage.v2.wiki.focus")}
			</V2Button>
			<V2Button size="xs" variant="secondary" onClick={actions.addNode}>
				{t("memoryPage.v2.wiki.addNode")}
			</V2Button>
			<span className="v2-kn-hud-switch">
				<Switch
					checked={nav.physicsOn}
					onCheckedChange={actions.togglePhysics}
					aria-label={t(nav.physicsOn ? "memoryPage.v2.wiki.physicsOn" : "memoryPage.v2.wiki.physicsOff")}
				/>
				<span>{t("memoryPage.v2.wiki.physics")}</span>
			</span>
			{(view.derived.hiddenGraphCount > 0 || nav.wikiExpandAll) && (
				<V2Button
					size="xs"
					variant={nav.wikiExpandAll ? "primary" : "secondary"}
					aria-pressed={nav.wikiExpandAll}
					onClick={() => view.patch((n) => ({ wikiExpandAll: !n.wikiExpandAll }))}
				>
					{nav.wikiExpandAll
						? t("memoryPage.v2.wiki.focusNeighborhood")
						: t("memoryPage.v2.wiki.expandAll", { count: view.derived.hiddenGraphCount })}
				</V2Button>
			)}
		</div>
	);
}

function ZoomHud({ view }: { view: KnView }) {
	const t = useT();
	const { actions } = view;
	return (
		<div className="v2-kn-zoom">
			<V2Button
				size="xs"
				variant="ghost"
				aria-label={t("memoryPage.v2.wiki.zoomOut")}
				title={t("memoryPage.v2.wiki.zoomOut")}
				onClick={() => actions.zoomBy(0.85)}
			>
				−
			</V2Button>
			<span className="v2-kn-zoom-value">{Math.round(view.cam.scale * 100)}%</span>
			<V2Button
				size="xs"
				variant="ghost"
				aria-label={t("memoryPage.v2.wiki.zoomIn")}
				title={t("memoryPage.v2.wiki.zoomIn")}
				onClick={() => actions.zoomBy(1.18)}
			>
				+
			</V2Button>
			<V2Button
				size="xs"
				variant="ghost"
				title={t("memoryPage.v2.wiki.resetTitle")}
				onClick={() => view.physics.setCam(IDENTITY_CAMERA)}
			>
				{t("memoryPage.v2.wiki.reset")}
			</V2Button>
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

export function WikiGraph({ view, cornerToggle }: { view: KnView; cornerToggle?: ReactNode }) {
	const t = useT();
	const { cam, nav, panning } = view;
	const grid = 24 * cam.scale;
	const isEmpty = view.derived.filteredNodes.length === 0;
	const hasFilter = Boolean(nav.query.trim() || nav.wikiCat !== "all" || nav.wikiTag);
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
			{cornerToggle && <div className="v2-kn-wiki-corner">{cornerToggle}</div>}
			<GraphCanvas view={view} />
			{isEmpty && view.vault.kind !== "loading" && (
				<div className="v2-kn-graph-empty" data-testid="wiki-graph-empty">
					<p>{t("memoryPage.v2.wiki.emptyFiltered")}</p>
					{hasFilter && (
						<V2Button
							size="sm"
							onClick={() => view.patch({ query: "", wikiCat: "all", wikiTag: "", wikiExpandAll: false })}
							data-testid="wiki-clear-filters-btn"
						>
							{t("memoryPage.v2.wiki.clearFilters")}
						</V2Button>
					)}
				</div>
			)}
			<div className="v2-kn-graph-foot">
				<div className="v2-kn-legend">
					{LEGEND.map((item) => (
						<span key={item.key}>
							<span className="v2-kn-legend-dot" data-dot={item.dot} />
							{t(`memoryPage.v2.wiki.legend.${item.key}`)}
						</span>
					))}
				</div>
				<div className="v2-kn-graph-hint">{t("memoryPage.v2.wiki.hint")}</div>
			</div>
			<ZoomHud view={view} />
		</div>
	);
}
