import type { ContextCategoryInfo, MemoryEntries, MemoryEntryView } from "@drone/shared";
import { useMemo, useState } from "react";
import { ChevronDownIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { openKnowledgeFor } from "../../stores/knowledge";
import { MemoryProposalBanner } from "../knowledge/MemoryProposalBanner";
import { useMemoryEntries } from "../use-memory-entries";
import { SegmentRow } from "./ContextView";
import { formatTokens } from "./context-model";
import "./memory-context-module.css";

const MAX_DISK_PREVIEW = 5;

function pickRecentMemoryEntries(entries: MemoryEntries | null): readonly MemoryEntryView[] {
	if (!entries) return [];
	const combined = [...(entries.projectAvailable ? (entries.project ?? []) : []), ...entries.global];
	return combined
		.sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))
		.slice(0, MAX_DISK_PREVIEW);
}

function MemoryModuleHeader({
	open,
	tokens,
	percent,
	entries,
	cwd,
	onToggle,
}: {
	open: boolean;
	tokens: number;
	percent: number;
	entries: MemoryEntries | null;
	cwd: string | null;
	onToggle: () => void;
}) {
	const t = useT();
	const globalCount = entries?.global.length ?? 0;
	const projectCount = entries?.projectAvailable ? (entries.project?.length ?? 0) : 0;
	return (
		<header className="v2-ctx-memory-head">
			<div className="v2-ctx-memory-top">
				<button type="button" className="v2-ctx-memory-toggle" aria-expanded={open} onClick={onToggle}>
					<span className="v2-ctx-memory-dot" aria-hidden="true" />
					<span className="v2-ctx-memory-title">{t("message.v2.panel.ctx.memoryModule.title")}</span>
					<span className="v2-ctx-memory-metrics">
						<span className="v2-ctx-num">{formatTokens(tokens)}</span>
						<span className="v2-ctx-pct">{percent.toFixed(1)}%</span>
					</span>
				</button>
				<button
					type="button"
					className="v2-ctx-memory-chevron"
					aria-expanded={open}
					aria-label={t(
						open ? "message.v2.panel.ctx.memoryModule.collapse" : "message.v2.panel.ctx.memoryModule.expand",
					)}
					onClick={onToggle}
				>
					<ChevronDownIcon size={12} className={open ? "" : "-rotate-90"} />
				</button>
			</div>
			<div className="v2-ctx-memory-meta">
				{entries ? (
					<span className="v2-ctx-memory-sub" data-testid="v2-ctx-memory-counts">
						{t("message.v2.panel.ctx.memoryModule.counts", {
							global: globalCount,
							project: projectCount,
						})}
					</span>
				) : (
					<span className="v2-ctx-memory-sub" />
				)}
				<button
					type="button"
					className="v2-ctx-memory-manage"
					aria-label={t("message.v2.panel.ctx.memoryModule.manageAria")}
					onClick={() => openKnowledgeFor(cwd ?? "", "memory")}
				>
					{t("message.v2.panel.ctx.memoryModule.manage")}
				</button>
			</div>
		</header>
	);
}

/**
 * 右栏「上下文」独立剥离的记忆模块：
 * 左侧强调色竖条 + 细边框卡片，展示全局/项目记忆条目数、本轮注入 Token/占比与「管理记忆 ↗」快捷入口；
 * 展开可查看本会话实际注入的 MEMORY.md / 观察记忆原文，或回退预览磁盘已生效记忆条目。
 */
export function MemoryContextModule({
	sessionId,
	cwd,
	category,
}: {
	sessionId: string;
	cwd: string | null;
	category?: ContextCategoryInfo;
}) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const { entries, reload } = useMemoryEntries(cwd);
	const segments = category?.segments ?? [];
	const previewEntries = useMemo(() => pickRecentMemoryEntries(entries), [entries]);

	return (
		<article className="v2-ctx-memory-card" data-testid="v2-ctx-memory-module">
			<MemoryModuleHeader
				open={open}
				tokens={category?.tokens ?? 0}
				percent={category?.percent ?? 0}
				entries={entries}
				cwd={cwd}
				onToggle={() => setOpen((prev) => !prev)}
			/>
			<MemoryProposalBanner cwd={cwd} compact onAccepted={reload} />
			{open && (
				<div className="v2-ctx-memory-body" data-testid="v2-ctx-memory-body">
					{segments.length > 0 ? (
						<ul className="v2-ctx-segs">
							{category?.omitted && (
								<li className="v2-ctx-note">
									{t("message.v2.panel.ctx.omitted", {
										count: category.omitted.count,
										tokens: formatTokens(category.omitted.tokens),
									})}
								</li>
							)}
							{segments.map((segment) => (
								<SegmentRow key={segment.id} sessionId={sessionId} segment={segment} />
							))}
						</ul>
					) : previewEntries.length > 0 ? (
						<div className="v2-ctx-memory-preview-wrap">
							<p className="v2-ctx-note">{t("message.v2.panel.ctx.memoryModule.diskPreviewHeading")}</p>
							<ul className="v2-ctx-memory-preview" data-testid="v2-ctx-memory-preview">
								{previewEntries.map((entry) => (
									<li
										key={`${entry.layer}:${entry.kind}:${entry.title}`}
										className="v2-ctx-memory-preview-item"
									>
										<span className="v2-ctx-kind">
											{t(
												entry.layer === "project"
													? "message.v2.panel.ctx.memoryModule.layerProject"
													: "message.v2.panel.ctx.memoryModule.layerGlobal",
											)}
										</span>
										<span className="v2-ctx-seg-label" title={entry.title}>
											{entry.title}
										</span>
									</li>
								))}
							</ul>
						</div>
					) : (
						<p className="v2-ctx-note v2-ctx-memory-empty">{t("message.v2.panel.ctx.memoryModule.empty")}</p>
					)}
				</div>
			)}
		</article>
	);
}
