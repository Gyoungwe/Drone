import { useState } from "react";
import { getPi } from "../../api";
import { ImagePreviewOverlay } from "../../components/chat/ImagePreview";
import {
	ComposerInputBody,
	ComposerMenus,
	ComposerNotices,
	ComposerQuotes,
} from "../../components/composer/ComposerParts";
import { RunConfigPicker } from "../../components/composer/RunConfigPicker";
import {
	type ComposerController,
	useComposerController,
} from "../../components/composer/use-composer-controller";
import { StopIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { ComposerChips } from "./ComposerChips";
import { PendingQueueStack } from "./PendingQueueStack";
import "../composer.css";

function PaperclipGlyph() {
	return (
		<svg
			width="14"
			height="14"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.7"
			strokeLinecap="round"
			aria-hidden="true"
		>
			<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
		</svg>
	);
}

function ArrowGlyph() {
	return (
		<svg
			width="12"
			height="12"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<line x1="5" y1="12" x2="19" y2="12" />
			<polyline points="12 5 19 12 12 19" />
		</svg>
	);
}

/** 底栏右侧：模型 · 引用文件（回形针）· 停止（生成中）· 主按钮（开始研究 / 排队 / 派发） */
function ComposerActions({ c, submitLabel }: { c: ComposerController; submitLabel: string }) {
	const t = useT();
	const openSettings = useSettingsStore((s) => s.openWith);
	const attach = async () => {
		const path = await getPi().pickPath("file", c.cwd ?? undefined);
		if (path) await c.files.attachPath(path);
	};
	const label = c.draft.subagent
		? t("composer.dispatch")
		: c.isStreaming
			? t("workbench.v2Composer.queue")
			: submitLabel;
	return (
		<div className="v2-composer-actions">
			<div
				className={`v2-composer-model${c.readOnly ? " is-disabled" : ""}`}
				title={t("composer.modelGroupHint")}
			>
				<RunConfigPicker />
			</div>
			<button
				type="button"
				className="v2-icon-btn"
				onClick={() => void attach()}
				disabled={c.readOnly}
				title={t("workbench.v2Composer.attach")}
				aria-label={t("workbench.v2Composer.attach")}
			>
				<PaperclipGlyph />
			</button>
			{c.isStreaming && (
				<button
					type="button"
					className="v2-icon-btn is-stop"
					onClick={() => void c.send.handleStop()}
					title={t("composer.stop")}
					aria-label={t("composer.stop")}
				>
					<StopIcon />
				</button>
			)}
			{(!c.isStreaming || c.hasContent) && (
				<button
					type="button"
					className="v2-submit"
					disabled={c.readOnly || c.noModel || !c.hasContent || c.send.sending}
					title={c.noModel ? t("composer.noModelHint") : undefined}
					onClick={() => (c.noModel ? openSettings("models") : void c.send.handleSend())}
					data-testid="composer-send"
				>
					<span>{label}</span>
					<ArrowGlyph />
				</button>
			)}
		</div>
	);
}

/**
 * V2 研究输入框（负责人给的 ResearchComposerWithHorizon 设计）：1px 细边卡片 + 两行正文 +
 * 细线分隔的底栏（左：项目 · 主助手 · 权限；右：模型 · 回形针 · 开始研究）。
 * 状态与行为全部来自 useComposerController（与旧输入框同一套：草稿、/ 命令、@ 引用与子智能体、
 * 图片、拖入文件、排队、停止、发送失败重试）；草坪线由页面在下方单独放。
 */
export function ResearchComposer({ submitLabel }: { submitLabel?: string }) {
	const t = useT();
	const c = useComposerController();
	const [dragActive, setDragActive] = useState(false);
	return (
		<section
			ref={c.boxRef}
			className="v2-composer"
			aria-label={t("composer.dropRegion")}
			data-testid="v2-composer"
			onDragOver={(event) => {
				event.preventDefault();
				if (!c.readOnly) setDragActive(true);
			}}
			onDragLeave={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragActive(false);
			}}
			onDrop={(event) => {
				setDragActive(false);
				void c.files.handleDrop(event);
			}}
		>
			<ComposerNotices c={c} hideQueueBar />
			<PendingQueueStack
				items={c.transcript?.pendingMessages ?? []}
				disabled={c.readOnly}
				onAction={(itemId, action) =>
					void c.send.handleQueueAction(itemId, action, () => c.textareaRef.current?.focus())
				}
			/>
			<div className={`v2-composer-card${dragActive ? " is-drop" : ""}`}>
				<ComposerMenus c={c} />
				<ComposerQuotes c={c} className="v2-composer-quotes" />
				<ComposerInputBody c={c} textClassName="v2-composer-text" />
				<div className="v2-composer-bar">
					<ComposerChips />
					<ComposerActions c={c} submitLabel={submitLabel ?? t("workbench.v2Composer.submit")} />
				</div>
			</div>
			{c.previewImage && (
				<ImagePreviewOverlay image={c.previewImage} onClose={() => c.setPreviewImage(null)} />
			)}
		</section>
	);
}
