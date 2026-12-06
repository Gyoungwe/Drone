import { useT } from "../../i18n";
import {
	type ArrowTone,
	degreeOf,
	edgeGeom,
	edgeLabelWidth,
	edgeStroke,
	evidenceArc,
	nodeRadius,
	nodeTone,
	translate,
} from "./geometry";
import { onNodePointerDown } from "./graph-pointer";
import type { WikiEdge, WikiNode } from "./types";
import type { KnView } from "./use-kn-view";
import { sanitizeWikiNodeTitle, useWikiNodeNames } from "./wiki-node-names";

/** 图谱 SVG 内容：箭头定义、二次贝塞尔语义边（带流动光珠与关系标签）、主枢纽 / 卫星节点。 */

const ARROWS: readonly ArrowTone[] = ["ink", "muted", "warn", "ok"];

export function ArrowDefs() {
	return (
		<defs>
			{ARROWS.map((tone) => (
				<marker
					key={tone}
					id={`v2-kn-arrow-${tone}`}
					viewBox="0 0 10 10"
					refX="7"
					refY="5"
					markerWidth="5.5"
					markerHeight="5.5"
					orient="auto-start-reverse"
				>
					<path d="M 1 2 L 8 5 L 1 8 z" className="v2-kn-arrow" data-tone={tone} />
				</marker>
			))}
		</defs>
	);
}

function EdgeView({ view, edge }: { view: KnView; edge: WikiEdge }) {
	const geom = edgeGeom(edge, view.data.nodes, view.physics.states, view.nav.selectedWikiId);
	if (!geom) return null;
	const focus = view.derived.focusId;
	const active = edge.from === focus || edge.to === focus;
	const style = edgeStroke(edge.kind, active);
	const labelW = edgeLabelWidth(edge.rel);
	return (
		<g data-edge-id={edge.id} className="v2-kn-edge" data-active={active || undefined}>
			<path
				className="v2-kn-edge-path"
				d={geom.d}
				stroke={style.stroke}
				strokeWidth={active ? 1.65 : 1.15}
				strokeDasharray={style.dash}
				markerEnd={`url(#v2-kn-arrow-${style.arrow})`}
			/>
			{active && (
				<circle
					data-pulse-edge={edge.id}
					r="2.7"
					cx={geom.mx.toFixed(1)}
					cy={geom.my.toFixed(1)}
					className="v2-kn-pulse"
					data-qc={edge.kind === "qc" || undefined}
				/>
			)}
			<g className="v2-kn-edge-label" transform={translate({ x: geom.mx, y: geom.my })}>
				<rect x={(-labelW / 2).toFixed(1)} y="-9" width={labelW.toFixed(1)} height="18" rx="9" />
				<text y="3.5" textAnchor="middle">
					{edge.rel}
				</text>
			</g>
		</g>
	);
}

export function GraphEdges({ view }: { view: KnView }) {
	const visible = view.derived.visibleIds;
	return (
		<g>
			{view.data.edges
				.filter((e) => visible.has(e.from) && visible.has(e.to))
				.map((edge) => (
					<EdgeView key={edge.id} view={view} edge={edge} />
				))}
		</g>
	);
}

function HubDecor({ node, r, tone }: { node: WikiNode; r: number; tone: string }) {
	const ratio = Math.min(1, (node.docIds.length + node.memoryIds.length) / 5);
	return (
		<>
			<g className="v2-kn-orbit">
				<circle r={r + 6.5} className="v2-kn-orbit-ring" />
				<circle cx="0" cy={-(r + 6.5)} r="1.5" className="v2-kn-orbit-dot" />
				<circle cx="0" cy={r + 6.5} r="1.5" className="v2-kn-orbit-dot" />
			</g>
			<path
				d={evidenceArc(r + 3.2, ratio)}
				stroke={tone}
				strokeWidth="1.6"
				strokeLinecap="round"
				opacity="0.85"
			/>
		</>
	);
}

function DegreeBadge({ r, degree }: { r: number; degree: number }) {
	return (
		<g transform={translate({ x: r * 0.72, y: -r * 0.72 })} className="v2-kn-degree">
			<circle r="7.5" />
			<text y="3" textAnchor="middle">
				{degree}
			</text>
		</g>
	);
}

function NodeBody({ view, node, displayName }: { view: KnView; node: WikiNode; displayName: string }) {
	const t = useT();
	const selected = node.id === view.nav.selectedWikiId;
	const hub = node.tier === "hub";
	const r = nodeRadius(node, selected);
	const tone = nodeTone(node);
	const fullTitle = `${displayName} · ${node.slug} (${node.kind})`;
	return (
		<>
			<title>{fullTitle}</title>
			{selected && <circle className="v2-kn-halo" r={r + 11} stroke={tone} />}
			{hub && <HubDecor node={node} r={r} tone={tone} />}
			<circle
				r={r}
				className="v2-kn-node-disc"
				stroke={selected ? "var(--color-ink)" : tone}
				strokeWidth={selected ? 2.1 : hub ? 1.7 : 1.4}
			/>
			{hub && <circle r="6" fill={tone} opacity="0.16" />}
			<circle r={hub ? 3.4 : 3.6} fill={tone} />
			{hub && <DegreeBadge r={r} degree={degreeOf(view.data.edges, node.id)} />}
			<text
				y={r + 17}
				textAnchor="middle"
				className="v2-kn-node-slug"
				data-strong={selected || hub || undefined}
			>
				{displayName}
			</text>
			<text y={r + 30} textAnchor="middle" className="v2-kn-node-kind">
				{node.kind}
				{hub ? t("memoryPage.v2.wiki.hubSuffix") : ""}
			</text>
		</>
	);
}

export function GraphNodes({ view }: { view: KnView }) {
	const { physics, patch } = view;
	const nodeNames = useWikiNodeNames(view.derived.nodes);
	const hover = (id: string | null) => {
		if (!physics.drag.current) patch({ hoveredWikiId: id });
	};
	return (
		<g>
			{view.derived.nodes.map((n) => (
				<g
					key={n.id}
					data-node-id={n.id}
					className="v2-kn-node"
					data-hub={n.tier === "hub" || undefined}
					data-dim={!view.derived.neighbors.has(n.id) || undefined}
					transform={translate(physics.states.get(n.id) ?? n)}
					onPointerEnter={() => hover(n.id)}
					onPointerLeave={() => hover(null)}
					onPointerDown={(e) => onNodePointerDown(view, n, e)}
				>
					<NodeBody view={view} node={n} displayName={nodeNames.get(n.id) ?? sanitizeWikiNodeTitle(n.slug)} />
				</g>
			))}
		</g>
	);
}
