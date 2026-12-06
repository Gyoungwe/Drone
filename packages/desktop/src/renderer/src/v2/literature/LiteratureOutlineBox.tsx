import { useEffect, useState } from "react";
import { useT } from "../../i18n";
import type { PaperSection } from "./literature-sections";
import type { TrailEntry } from "./use-reading-trail";

export interface LiteratureOutlineBoxProps {
	trail: readonly TrailEntry[];
	sections: readonly PaperSection[];
	isPdf: boolean;
	numPages: number | null;
	currentPage: number;
	expandSectionsNonce?: number;
	onFocusEntry: (entry: TrailEntry) => void;
	onJumpSource: (pageOrRange: string, text: string) => void;
	onJumpSection: (section: PaperSection) => void;
	onJumpPage: (page: number) => void;
}

type OutlineMode = "trail" | "sections";

/** 「[原文↵]」/「[跳至原文 ↵]」共用小按钮：所有阅读足迹入口统一 testid 与无障碍标签。 */
export function JumpSourceButton({ compact, onClick }: { compact?: boolean; onClick: () => void }) {
	const t = useT();
	return (
		<button
			type="button"
			className="v2-lit-jump-btn"
			data-testid="lit-jump-source"
			title={t("literature.trail.jumpSourceHint")}
			aria-label={t("literature.trail.jumpSourceHint")}
			onClick={onClick}
		>
			{compact ? t("literature.trail.jumpShort") : t("literature.trail.jumpSource")}
		</button>
	);
}

export function trailTagLabel(entry: TrailEntry, t: ReturnType<typeof useT>): string {
	if (entry.kind === "anchor") return t("literature.trail.tagCompanion");
	return entry.note.mode === "explain"
		? t("literature.trail.tagExplain")
		: t("literature.trail.tagTranslate");
}

function trailSummary(entry: TrailEntry): string {
	if (entry.kind === "anchor") return entry.anchor.sourceText || entry.anchor.prompt;
	return entry.note.translation || entry.note.sourceText;
}

function trailSource(entry: TrailEntry): { pageOrRange: string; text: string } {
	if (entry.kind === "anchor")
		return { pageOrRange: entry.anchor.pageOrRange, text: entry.anchor.sourceText };
	return { pageOrRange: entry.note.pageOrRange, text: entry.note.sourceText };
}

function TrailList({ trail, onFocusEntry, onJumpSource }: LiteratureOutlineBoxProps) {
	const t = useT();
	if (trail.length === 0) return <p className="v2-lit-side-empty">{t("literature.trail.empty")}</p>;
	return (
		<ol className="v2-lit-outline-list" data-testid="lit-outline-trail">
			{trail.map((entry) => {
				const source = trailSource(entry);
				return (
					<li key={entry.id} className="v2-lit-outline-row" data-kind={entry.kind}>
						<button
							type="button"
							className="v2-lit-outline-main"
							data-testid="lit-outline-entry"
							onClick={() => onFocusEntry(entry)}
						>
							<span className="v2-lit-outline-seq">#{entry.seq}</span>
							<span className="v2-lit-outline-tag">{trailTagLabel(entry, t)}</span>
							<span className="v2-lit-outline-text">{trailSummary(entry)}</span>
						</button>
						<JumpSourceButton compact onClick={() => onJumpSource(source.pageOrRange, source.text)} />
					</li>
				);
			})}
		</ol>
	);
}

function SectionList({
	sections,
	isPdf,
	numPages,
	currentPage,
	onJumpSection,
	onJumpPage,
}: LiteratureOutlineBoxProps) {
	const t = useT();
	if (sections.length > 0) {
		return (
			<ol className="v2-lit-outline-list" data-testid="lit-outline-sections">
				{sections.map((section) => (
					<li key={section.id} className="v2-lit-outline-row" data-level={section.level}>
						<button type="button" className="v2-lit-outline-main" onClick={() => onJumpSection(section)}>
							<span className="v2-lit-outline-text">{section.title}</span>
							{section.page !== null && <span className="v2-lit-outline-seq">p.{section.page}</span>}
						</button>
					</li>
				))}
			</ol>
		);
	}
	if (!isPdf || !numPages) return <p className="v2-lit-side-empty">{t("literature.trail.sectionsEmpty")}</p>;
	return (
		<div className="v2-lit-outline-pages" data-testid="lit-outline-pages">
			<p className="v2-lit-side-empty">{t("literature.trail.noBookmarks")}</p>
			<div className="v2-lit-outline-page-grid">
				{Array.from({ length: numPages }, (_, i) => i + 1).map((page) => (
					<button
						key={page}
						type="button"
						className="v2-lit-note-page"
						aria-current={page === currentPage ? "page" : undefined}
						onClick={() => onJumpPage(page)}
					>
						{page}
					</button>
				))}
			</div>
		</div>
	);
}

/** 右栏顶部常驻「目录导览」：阅读目录（译注 / 精解 / 伴读按序）与文章章节双切换，可折叠。 */
export function LiteratureOutlineBox(props: LiteratureOutlineBoxProps) {
	const t = useT();
	const [mode, setMode] = useState<OutlineMode>("trail");
	const [open, setOpen] = useState(true);
	useEffect(() => {
		if (!props.expandSectionsNonce) return;
		setOpen(true);
		setMode("sections");
	}, [props.expandSectionsNonce]);
	return (
		<details
			className="v2-lit-outline"
			open={open}
			onToggle={(e) => setOpen(e.currentTarget.open)}
			data-testid="lit-outline-box"
		>
			<summary className="v2-lit-outline-summary">{t("literature.trail.outlineTitle")}</summary>
			<fieldset className="v2-lit-outline-modes" aria-label={t("literature.trail.outlineTitle")}>
				<button
					type="button"
					className="v2-lit-outline-mode"
					aria-pressed={mode === "trail"}
					data-testid="lit-outline-mode-trail"
					onClick={() => setMode("trail")}
				>
					{t("literature.trail.modeTrail", { count: props.trail.length })}
				</button>
				<button
					type="button"
					className="v2-lit-outline-mode"
					aria-pressed={mode === "sections"}
					data-testid="lit-outline-mode-sections"
					onClick={() => setMode("sections")}
				>
					{t("literature.trail.modeSections")}
				</button>
			</fieldset>
			{mode === "trail" ? <TrailList {...props} /> : <SectionList {...props} />}
		</details>
	);
}
