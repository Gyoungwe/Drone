import { useRef, useState } from "react";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { ImagePreviewOverlay } from "../chat/ImagePreview";
import { SessionUsageSummary } from "../chat/UsageSettlement";
import { ArrowUpIcon, PlusIcon, StopIcon } from "../icons";
import { ComposerInputBody, ComposerMenus, ComposerNotices, ComposerQuotes } from "./ComposerParts";
import { ContextRing } from "./ContextRing";
import { RunConfigPicker } from "./RunConfigPicker";
import { useComposerController } from "./use-composer-controller";

/**
 * 底部输入框：自动增高、Enter 发送、生成中显示停止（输入中仍可排队发送）；centered 用于空态居中布局。
 * 状态与行为全在 useComposerController（新旧外壳共用），本组件只做旧界面的标记装配。
 * 消息开头的 @ 还能选子智能体（S9）：选中成胶囊，Enter 按胶囊直接派发（= 面板单任务派发）。
 */
export function Composer({ centered = false }: { centered?: boolean }) {
	const t = useT();
	const c = useComposerController();
	const openSettings = useSettingsStore((s) => s.openWith);
	const [dragActive, setDragActive] = useState(false);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const { readOnly, noModel, imagesSupported, activeSessionId, send, files, isStreaming, hasContent } = c;
	const { subagent } = c.draft;
	const { sending, handleSend } = send;

	return (
		<section
			ref={c.boxRef}
			className={`drone-composer ${centered ? "w-full max-w-[760px]" : "shrink-0 px-4 pb-2"} relative`}
			aria-label={t("composer.dropRegion")}
			onDragOver={(event) => {
				event.preventDefault();
				if (!readOnly) setDragActive(true);
			}}
			onDragLeave={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragActive(false);
			}}
			onDrop={(event) => {
				setDragActive(false);
				void files.handleDrop(event);
			}}
		>
			<div className="mx-auto max-w-[760px]">
				{dragActive && (
					<div
						className="pointer-events-none absolute inset-x-0 top-0 z-10 rounded-2xl border-2 border-dashed border-ink-faint bg-[var(--highlight)] px-3 py-2 text-center text-xs text-ink-dim"
						data-testid="composer-drop-target"
					>
						{t("composer.dropTarget")}
					</div>
				)}
				<ComposerNotices c={c} />
				<div className="relative rounded-2xl border-[0.5px] border-border bg-surface shadow-soft">
					<ComposerMenus c={c} />
					<ComposerQuotes c={c} className="px-3 pt-2" />
					<div className="px-3 pt-2 pb-4">
						<ComposerInputBody
							c={c}
							textClassName="block max-h-[200px] w-full resize-none bg-transparent text-[14px] outline-none placeholder:text-ink-faint select-text"
						/>
					</div>
					<div className="flex items-center gap-2 px-3 pb-2">
						<input
							ref={fileInputRef}
							type="file"
							accept="image/*"
							multiple
							className="hidden"
							onChange={(e) => {
								files.handleFiles(e.target.files);
								e.target.value = "";
							}}
						/>
						<button
							type="button"
							className="-ml-1 flex h-7 w-7 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-hover hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent"
							aria-label={t("composer.addImage")}
							title={!imagesSupported ? t("composer.imageUnsupported") : undefined}
							disabled={readOnly || !imagesSupported}
							onClick={() => fileInputRef.current?.click()}
						>
							<PlusIcon size={18} />
						</button>
						{/* 中缝：@ 子智能体胶囊在场时提示 Enter = 派发（与 S9 输入框底栏一致） */}
						<div className="min-w-0 flex-1 truncate text-[11px] text-ink-faint" data-testid="composer-hint">
							{subagent ? t("composer.dispatchHint") : null}
						</div>
						{/* 右侧控件组（U5b）：[模型 · 模式 · 强度 pill（含权限/运行配置）] [上下文环] [发送/停止] */}
						<div
							className={`composer-model-group${readOnly ? " pointer-events-none opacity-40" : ""}`}
							title={t("composer.modelGroupHint")}
						>
							<RunConfigPicker />
						</div>
						<ContextRing extra={<SessionUsageSummary sessionId={activeSessionId} />} />
						{isStreaming ? (
							<button
								type="button"
								className="flex h-8 w-8 items-center justify-center rounded-full bg-ink text-on-ink transition-colors hover:bg-err"
								onClick={() => void send.handleStop()}
								aria-label={t("composer.stop")}
								title={t("composer.stop")}
							>
								<StopIcon />
							</button>
						) : null}
						{!isStreaming || hasContent ? (
							<button
								type="button"
								className="flex h-8 w-8 items-center justify-center rounded-full bg-ink text-on-ink transition-colors hover:bg-ink-2 disabled:opacity-30"
								disabled={readOnly || !hasContent || sending || noModel}
								onClick={() => {
									if (noModel) {
										openSettings("models");
										return;
									}
									void handleSend();
								}}
								aria-label={subagent ? t("composer.dispatch") : t("composer.send")}
								title={subagent ? t("composer.dispatch") : t("composer.send")}
								data-testid="composer-send"
							>
								<ArrowUpIcon size={20} />
							</button>
						) : null}
					</div>
				</div>
			</div>
			{c.previewImage && (
				<ImagePreviewOverlay image={c.previewImage} onClose={() => c.setPreviewImage(null)} />
			)}
		</section>
	);
}
