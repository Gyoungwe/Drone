import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { AtMenu } from "./AtMenu";
import { AttachmentChip } from "./AttachmentChip";
import { ImageTray } from "./ImageTray";
import { QueueBar } from "./QueueBar";
import { QuoteChip } from "./QuoteChip";
import { SendErrorBar } from "./SendErrorBar";
import { SlashMenu } from "./SlashMenu";
import { SlashPill } from "./SlashPill";
import { SubagentChip } from "./SubagentChip";
import { COMPOSER_LINE_PX } from "./slash-pill";
import type { ComposerController } from "./use-composer-controller";

/**
 * 输入框的共用部件（新旧外壳同一套，外壳只决定外框与底栏）：
 * 上方提示（发送失败 / 反馈 / 排队 / 图片托盘 / 未配置模型）、命令与 @ 菜单、引用胶囊、正文（行首胶囊 + textarea）。
 */

/** 输入框上方的提示区 */
export function ComposerNotices({ c }: { c: ComposerController }) {
	const t = useT();
	const openSettings = useSettingsStore((s) => s.openWith);
	const { send, draft } = c;
	const queue = c.transcript.followUpQueue;
	return (
		<>
			{send.error && <SendErrorBar error={send.error} onRetry={() => void send.handleSend()} />}
			{send.feedback && !send.error && (
				<p className={`mb-2 text-xs ${send.feedback.tone === "warn" ? "text-warn" : "text-ink-dim"}`}>
					{send.feedback.message}
				</p>
			)}
			{queue.length > 0 && (
				<QueueBar
					text={queue[0] ?? ""}
					onRestore={() => void send.handleRestoreQueue(() => c.textareaRef.current?.focus())}
				/>
			)}
			<ImageTray
				images={draft.images}
				onPreview={c.setPreviewImage}
				onRemove={(index) => draft.setImages((prev) => prev.filter((_, i) => i !== index))}
			/>
			{c.noModel && !c.readOnly && (
				<button
					type="button"
					className="mb-2 w-full rounded-xl border border-border bg-hover px-3 py-2 text-left text-[12px] text-ink-2"
					onClick={() => openSettings("models")}
				>
					{t("composer.noModelHint")}
				</button>
			)}
		</>
	);
}

/**
 * 斜杠 / @ 补全面板：锚定输入框上沿的浮层（absolute bottom-full），不占文档流——
 * 空态居中布局里一开菜单不会把输入框推下去；宽度与输入框一致。
 */
export function ComposerMenus({ c }: { c: ComposerController }) {
	const { slash, at } = c;
	if (!slash.slashOpen && !at.atOpen) return null;
	return (
		<div className="absolute inset-x-0 bottom-full z-(--z-dropdown)" data-testid="composer-menu-anchor">
			{slash.slashOpen && (
				<SlashMenu
					commands={slash.slashCommands}
					showSpecialized={slash.showSpecialized}
					workflowDirection={slash.workflowDirection}
					onBackToWorkflows={slash.backToWorkflows}
					onToggleSpecialized={slash.toggleSpecialized}
					query={slash.slashQuery}
					selectedIndex={slash.slashSelected}
					onSelectedIndexChange={slash.setSlashSelected}
					onPick={(command) => void slash.handleSlashPick(command)}
				/>
			)}
			{at.atOpen && (
				<AtMenu
					items={at.atItems}
					agentsOffered={at.agentsOffered}
					selectedIndex={at.atSelected}
					onSelectedIndexChange={at.setAtSelected}
					onPick={at.handleAtPick}
				/>
			)}
		</div>
	);
}

/** 引用胶囊区：独占顶部一行（专为选中引用留的位置，不占正文宽度） */
export function ComposerQuotes({ c, className = "" }: { c: ComposerController; className?: string }) {
	const { quotes, setQuotes } = c.draft;
	if (quotes.length === 0) return null;
	return (
		<div className={`flex flex-wrap items-center gap-2 ${className}`}>
			{quotes.map((quote) => (
				<QuoteChip
					key={quote}
					quote={quote}
					onRemove={() => setQuotes((prev) => prev.filter((q) => q !== quote))}
				/>
			))}
		</div>
	);
}

/**
 * 正文：slash / @ 子智能体 / @ 文件胶囊是正文前的行内 token——胶囊绝对定位在首行行首，
 * textarea 用 text-indent 让出宽度；胶囊过宽（> 60%）时退为上方独立一行。textarea 恒在同一位置，不丢焦点。
 */
export function ComposerInputBody({ c, textClassName }: { c: ComposerController; textClassName: string }) {
	const { draft, layout, slash, at } = c;
	return (
		<div ref={layout.bodyRef} className="relative">
			{layout.hasChips && (
				<div
					ref={layout.chipsRef}
					data-testid="composer-chips"
					data-layout={layout.chipsInline ? "inline" : "row"}
					className={
						layout.chipsInline
							? "absolute top-0 left-0 z-[1] flex items-center gap-2"
							: "mb-1 flex flex-wrap items-center gap-2"
					}
					style={layout.chipsInline ? { height: COMPOSER_LINE_PX } : undefined}
				>
					{draft.slashCommand && (
						<SlashPill name={draft.slashCommand} onRemove={() => slash.restoreSlashPill()} />
					)}
					{draft.subagent && (
						<SubagentChip
							name={draft.subagent}
							source={c.subagentSource}
							onRemove={() => c.restoreSubagentChip()}
						/>
					)}
					{draft.attachments.map((path, index) => (
						<AttachmentChip key={path} path={path} onRemove={() => at.handleAttachmentRemove(index)} />
					))}
				</div>
			)}
			<textarea
				ref={c.textareaRef}
				data-testid="composer-input"
				className={textClassName}
				style={{ lineHeight: `${COMPOSER_LINE_PX}px`, textIndent: layout.textIndent }}
				placeholder={c.placeholder}
				value={draft.text}
				rows={1}
				disabled={c.readOnly || c.send.sending}
				onChange={c.handleTextChange}
				onKeyDown={c.handleKeyDown}
				onSelect={c.handleSelect}
				onPaste={c.files.handlePaste}
			/>
		</div>
	);
}
