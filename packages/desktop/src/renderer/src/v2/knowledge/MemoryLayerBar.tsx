import { MEMORY_SOURCE_KINDS, type MemorySourceKind } from "@drone/shared";
import { useI18nStore, useT } from "../../i18n";
import { ListHint } from "./KnParts";

export type MemoryViewMode = "grouped" | "timeline";

export interface MemoryLayerBarProps {
	total: number;
	busy: boolean;
	ready: boolean;
	viewMode: MemoryViewMode;
	hasSnapshot: boolean;
	restoring: boolean;
	onViewMode: (mode: MemoryViewMode) => void;
	onConsolidate: () => void;
	onRestoreSnapshot: () => void;
	onAdd: () => void;
}

/** 记忆层顶栏：视图切换胶囊（主题分组 / 时间流）+ 整理记忆 + 恢复快照 + 记一条。 */
export function MemoryLayerBar(props: MemoryLayerBarProps) {
	const t = useT();
	const isEn = useI18nStore((s) => s.language === "en");
	return (
		<div className="v2-kn-memory-bar">
			<ListHint
				text={t("memoryPage.v2.memory.hint")}
				count={t("memoryPage.v2.memory.count", { count: props.total })}
			/>
			<div className="v2-kn-memory-bar-actions">
				<fieldset
					className="v2-kn-view-pills"
					aria-label={isEn ? "Memory view mode" : "记忆视图切换"}
					data-testid="v2-kn-memory-view-pills"
				>
					<button
						type="button"
						className="v2-kn-view-pill"
						aria-pressed={props.viewMode === "grouped"}
						onClick={() => props.onViewMode("grouped")}
						data-testid="v2-kn-memory-view-grouped"
					>
						{isEn ? "Grouped" : "主题分组"}
					</button>
					<button
						type="button"
						className="v2-kn-view-pill"
						aria-pressed={props.viewMode === "timeline"}
						onClick={() => props.onViewMode("timeline")}
						data-testid="v2-kn-memory-view-timeline"
					>
						{isEn ? "Timeline" : "时间流"}
					</button>
				</fieldset>
				{props.hasSnapshot && (
					<button
						type="button"
						className="v2-cap-btn is-small"
						disabled={props.busy || props.restoring}
						onClick={props.onRestoreSnapshot}
						data-testid="v2-kn-memory-restore-btn"
					>
						{isEn ? "Restore Snapshot" : "恢复上次整理"}
					</button>
				)}
				<button
					type="button"
					className="v2-cap-btn is-small"
					disabled={props.busy || !props.ready || props.total < 2}
					onClick={props.onConsolidate}
					data-testid="v2-kn-memory-consolidate-btn"
				>
					{isEn ? "Consolidate" : "整理记忆"}
				</button>
				<button
					type="button"
					className="v2-cap-btn is-small"
					disabled={props.busy || !props.ready}
					onClick={props.onAdd}
				>
					{t("memoryPage.v2.memory.add")}
				</button>
			</div>
		</div>
	);
}

export function MemorySourceFilterBar({
	sourceKind,
	sourceRef,
	loading,
	hasActive,
	onKindChange,
	onRefChange,
	onSubmit,
	onClear,
}: {
	sourceKind: MemorySourceKind | "";
	sourceRef: string;
	loading: boolean;
	hasActive: boolean;
	onKindChange: (kind: MemorySourceKind | "") => void;
	onRefChange: (ref: string) => void;
	onSubmit: () => void;
	onClear: () => void;
}) {
	const t = useT();
	return (
		<form
			className="v2-kn-source-filter"
			data-testid="v2-kn-source-filter"
			onSubmit={(e) => {
				e.preventDefault();
				onSubmit();
			}}
		>
			<select
				className="v2-kn-source-select"
				aria-label={t("memoryPage.v2.memory.sourceKindLabel")}
				value={sourceKind}
				onChange={(e) => onKindChange(e.target.value as MemorySourceKind | "")}
			>
				<option value="">{t("memoryPage.v2.memory.sourceKindAll")}</option>
				{MEMORY_SOURCE_KINDS.map((k) => (
					<option key={k} value={k}>
						{t(`memoryPage.v2.memory.sourceKind.${k}`)}
					</option>
				))}
			</select>
			<input
				type="text"
				className="v2-kn-source-input"
				value={sourceRef}
				placeholder={t("memoryPage.v2.memory.sourceFilterPlaceholder")}
				onChange={(e) => onRefChange(e.target.value)}
			/>
			<button
				type="submit"
				className="v2-cap-btn is-small"
				disabled={loading || !sourceRef.trim()}
				data-testid="v2-kn-source-search-btn"
			>
				{t("memoryPage.v2.memory.sourceSearch")}
			</button>
			{hasActive && (
				<button type="button" className="v2-kn-link" onClick={onClear}>
					{t("memoryPage.v2.memory.sourceClear")}
				</button>
			)}
		</form>
	);
}
