import { StreamBar } from "../settings/parts";
import { DocReader } from "./DocReader";
import { Inspector } from "./Inspector";
import { KnowledgeList } from "./KnowledgeList";
import { MemoryLayer } from "./MemoryLayer";
import { LayerToolbar, PageHead } from "./PageHead";
import type { CognitiveLayer } from "./types";
import { type KnView, useKnView } from "./use-kn-view";
import { WikiLayer } from "./WikiLayer";
import "../settings/settings.css";
import "../skills/skills.css";
import "./knowledge.css";
import "./knowledge-reader.css";
import "./knowledge-graph.css";
import "./knowledge-svg.css";
import "./knowledge-panels.css";

/**
 * V2「知识与记忆」三层工作台（负责人原型 KnowledgeWikiMemoryView，静态原型：只有示例数据，不接宿主）：
 * 中栏 = 知识库（原料仓 + 原知识阅读器）↔ Wiki 概念网络（弹簧物理图谱 / 词条目录）↔ 记忆；右栏 = 关联溯源。
 */

function LayerBody({ view }: { view: KnView }) {
	if (view.nav.layer === "wiki") return <WikiLayer view={view} />;
	if (view.nav.layer === "memory") return <MemoryLayer view={view} />;
	const doc = view.derived.readingDoc;
	return doc ? <DocReader view={view} doc={doc} /> : <KnowledgeList view={view} />;
}

export function KnowledgeMemoryView({ initialLayer = "wiki" }: { initialLayer?: CognitiveLayer }) {
	const view = useKnView(initialLayer);
	return (
		<div className="v2-kn" data-testid="knowledge-memory-view">
			<main className="v2-kn-sheet">
				<div className="v2-kn-col">
					<PageHead view={view} />
					<LayerToolbar view={view} />
					<div className="v2-kn-stream">
						<StreamBar active={view.nav.streaming} />
					</div>
					<LayerBody view={view} />
				</div>
			</main>
			<Inspector view={view} />
		</div>
	);
}
