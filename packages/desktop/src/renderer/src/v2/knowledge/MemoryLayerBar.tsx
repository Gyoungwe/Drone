import { MEMORY_SOURCE_KINDS, type MemorySourceKind } from "@drone/shared";
import { useI18nStore, useT } from "../../i18n";
import { CountBadge, Segmented, Select, V2Button } from "../primitives";
import { ListHint } from "./KnParts";

export type MemoryViewMode = "grouped" | "timeline";

export interface MemoryLayerBarProps {
	total: number;
	busy: boolean;
	ready: boolean;
	viewMode: MemoryViewMode;
	hasSnapshot: boolean;
	restoring: boolean;
	pendingProposalsCount?: number;
	sideOpen?: boolean;
	onOpenProposals?: () => void;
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
				<div data-testid="v2-kn-memory-view-pills">
					<Segmented
						size="sm"
						label={isEn ? "Memory view mode" : "记忆视图切换"}
						value={props.viewMode}
						options={[
							{ value: "grouped", label: isEn ? "Grouped" : "主题分组" },
							{ value: "timeline", label: isEn ? "Timeline" : "时间流" },
						]}
						onChange={props.onViewMode}
					/>
				</div>
				{!props.sideOpen && (props.pendingProposalsCount ?? 0) > 0 && props.onOpenProposals && (
					<V2Button
						size="sm"
						variant="secondary"
						onClick={props.onOpenProposals}
						data-testid="v2-kn-memory-proposals-btn"
					>
						<span>{t("memoryPage.v2.pendingProposalsBtn")}</span>
						<CountBadge count={props.pendingProposalsCount ?? 0} />
					</V2Button>
				)}
				{props.hasSnapshot && (
					<V2Button
						size="sm"
						disabled={props.busy || props.restoring}
						onClick={props.onRestoreSnapshot}
						data-testid="v2-kn-memory-restore-btn"
					>
						{isEn ? "Restore Snapshot" : "恢复上次整理"}
					</V2Button>
				)}
				<V2Button
					size="sm"
					disabled={props.busy || !props.ready || props.total < 2}
					onClick={props.onConsolidate}
					data-testid="v2-kn-memory-consolidate-btn"
				>
					{isEn ? "Consolidate" : "整理记忆"}
				</V2Button>
				<V2Button size="sm" disabled={props.busy || !props.ready} onClick={props.onAdd}>
					{t("memoryPage.v2.memory.add")}
				</V2Button>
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
	const options = [
		{ value: "", label: t("memoryPage.v2.memory.sourceKindAll") },
		...MEMORY_SOURCE_KINDS.map((k) => ({
			value: k,
			label: t(`memoryPage.v2.memory.sourceKind.${k}`),
		})),
	];
	return (
		<form
			className="v2-kn-source-filter"
			data-testid="v2-kn-source-filter"
			onSubmit={(e) => {
				e.preventDefault();
				onSubmit();
			}}
		>
			<Select
				size="sm"
				label={t("memoryPage.v2.memory.sourceKindLabel")}
				value={sourceKind}
				options={options}
				onChange={(val) => onKindChange(val as MemorySourceKind | "")}
			/>
			<input
				type="text"
				className="v2-kn-source-input"
				value={sourceRef}
				placeholder={t("memoryPage.v2.memory.sourceFilterPlaceholder")}
				onChange={(e) => onRefChange(e.target.value)}
			/>
			<V2Button
				type="submit"
				size="sm"
				disabled={loading || !sourceRef.trim()}
				data-testid="v2-kn-source-search-btn"
			>
				{t("memoryPage.v2.memory.sourceSearch")}
			</V2Button>
			{hasActive && (
				<V2Button variant="link" size="xs" onClick={onClear}>
					{t("memoryPage.v2.memory.sourceClear")}
				</V2Button>
			)}
		</form>
	);
}
