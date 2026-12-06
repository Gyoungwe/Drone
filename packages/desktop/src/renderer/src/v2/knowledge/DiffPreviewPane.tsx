import { useState } from "react";
import { type MessageKey, useT } from "../../i18n";

const CATEGORY_KEYS: Record<string, MessageKey> = {
	frontmatter: "memoryPage.v2.tidy.cat.frontmatter",
	encoding: "memoryPage.v2.tidy.cat.encoding",
	links: "memoryPage.v2.tidy.cat.links",
	moves: "memoryPage.v2.tidy.cat.moves",
	logseq: "memoryPage.v2.tidy.cat.logseq",
	format: "memoryPage.v2.tidy.cat.format",
};

export interface ParsedDiffLine {
	id: string;
	kind: "meta" | "hunk" | "add" | "del" | "ctx";
	oldNum: number | null;
	newNum: number | null;
	text: string;
}

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;

export function parseUnifiedDiff(diff: string): ParsedDiffLine[] {
	const out: ParsedDiffLine[] = [];
	let oldLine = 0;
	let newLine = 0;
	let seq = 0;
	for (const raw of diff.split("\n")) {
		const id = `d-${seq++}`;
		if (raw.startsWith("---") || raw.startsWith("+++") || raw.startsWith("Index:") || raw.startsWith("===")) {
			out.push({ id, kind: "meta", oldNum: null, newNum: null, text: raw });
			continue;
		}
		const hunk = HUNK_RE.exec(raw);
		if (hunk) {
			oldLine = Number(hunk[1]);
			newLine = Number(hunk[2]);
			out.push({ id, kind: "hunk", oldNum: null, newNum: null, text: raw });
			continue;
		}
		if (raw.startsWith("+")) {
			out.push({ id, kind: "add", oldNum: null, newNum: newLine++, text: raw });
		} else if (raw.startsWith("-")) {
			out.push({ id, kind: "del", oldNum: oldLine++, newNum: null, text: raw });
		} else {
			out.push({
				id,
				kind: "ctx",
				oldNum: oldLine > 0 ? oldLine++ : null,
				newNum: newLine > 0 ? newLine++ : null,
				text: raw,
			});
		}
	}
	return out;
}

export interface DiffPreviewPaneProps {
	path: string;
	diff: string;
	categories?: readonly string[];
	summary?: string;
}

/** 实时 Unified Diff 预览窗：柔和红绿语义底色展示删除/新增行与行号，支持切换说明详情。 */
export function DiffPreviewPane({ path, diff, categories, summary }: DiffPreviewPaneProps) {
	const t = useT();
	const [mode, setMode] = useState<"diff" | "detail">("diff");
	const lines = parseUnifiedDiff(diff);
	const added = lines.filter((l) => l.kind === "add").length;
	const removed = lines.filter((l) => l.kind === "del").length;

	return (
		<div className="v2-kn-diff-pane" data-testid="v2-kn-diff-preview">
			<div className="v2-kn-diff-head">
				<div className="v2-kn-diff-title">
					<span className="v2-kn-mono">{path}</span>
					<span className="v2-kn-diff-stat is-add">+{added}</span>
					<span className="v2-kn-diff-stat is-del">-{removed}</span>
				</div>
				<div className="v2-kn-pills is-small" role="tablist">
					<button
						type="button"
						role="tab"
						aria-selected={mode === "diff"}
						className={mode === "diff" ? "is-on" : ""}
						onClick={() => setMode("diff")}
					>
						{t("memoryPage.v2.tidy.viewDiff")}
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={mode === "detail"}
						className={mode === "detail" ? "is-on" : ""}
						onClick={() => setMode("detail")}
					>
						{t("memoryPage.v2.tidy.viewDetail")}
					</button>
				</div>
			</div>
			{mode === "diff" ? (
				<section className="v2-kn-diff-scroll" aria-label={path}>
					{lines.map((line) => (
						<div key={line.id} className={`v2-kn-diff-line is-${line.kind}`}>
							<span className="v2-kn-diff-ln">{line.oldNum ?? ""}</span>
							<span className="v2-kn-diff-ln">{line.newNum ?? ""}</span>
							<span className="v2-kn-diff-code">{line.text || " "}</span>
						</div>
					))}
				</section>
			) : (
				<div className="v2-kn-diff-detail">
					<p className="v2-kn-diff-detail-note">{summary ?? t("memoryPage.v2.tidy.detailDefault")}</p>
					{categories && categories.length > 0 && (
						<div className="v2-kn-onboard-chips">
							{categories.map((cat) => (
								<span key={cat} className="v2-kn-onboard-chip">
									{CATEGORY_KEYS[cat] ? t(CATEGORY_KEYS[cat]) : cat}
								</span>
							))}
						</div>
					)}
				</div>
			)}
		</div>
	);
}
