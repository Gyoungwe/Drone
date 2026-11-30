import { useEffect } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { type BotRow, useBotsStore } from "../../stores/bots";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { Button } from "../ui/Button";
import { PageHeader, PageShell } from "../ui/PageHeader";
import { BotDetailPane } from "./BotDetailPane";
import { BotEditForm } from "./BotEditForm";
import { BotRoster } from "./BotRoster";
import { SigningNotice } from "./SigningNotice";
import { useBotWaitingCounts } from "./use-bot-attention";
import { useBotEditor } from "./use-bot-editor";

/** 名册里的模型显示与表单都读按名字存的模型偏好；设置弹窗没打开过时这里补读一次。 */
function useModelPrefs() {
	const loaded = useSettingsStore((s) => s.modelPrefs !== null);
	useEffect(() => {
		if (loaded) return;
		void getPi()
			.getModelPrefs()
			.then((modelPrefs) => useSettingsStore.setState({ modelPrefs }));
	}, [loaded]);
}

function RosterColumn({
	rows,
	waiting,
	onCreate,
}: {
	rows: BotRow[];
	waiting: Record<string, number>;
	onCreate: (from: HTMLElement) => void;
}) {
	const t = useT();
	const lastRuns = useBotsStore((s) => s.lastRuns);
	const loading = useBotsStore((s) => s.loading);
	const loaded = useBotsStore((s) => s.loaded);
	const error = useBotsStore((s) => s.error);
	const selectedKey = useBotsStore((s) => s.selectedKey);
	const select = useBotsStore((s) => s.select);
	const retry = () => void useBotsStore.getState().load(useBotsStore.getState().cwd);
	return (
		<div className="w-80 shrink-0 border-r border-border px-3 py-4">
			{loading && !loaded && <p className="px-2 text-[12px] text-ink-faint">{t("bots.page.loading")}</p>}
			{error && (
				<div className="px-2 text-[12px] text-err" role="alert">
					{t("bots.page.loadFailed", { error })}
					<Button size="sm" onClick={retry}>
						{t("bots.page.retry")}
					</Button>
				</div>
			)}
			<BotRoster
				rows={rows}
				waiting={waiting}
				lastRuns={lastRuns}
				selectedKey={selectedKey}
				onOpen={select}
			/>
			<button
				type="button"
				className="mt-3 w-full rounded-lg border border-dashed border-border py-2 text-[13px] text-ink-dim hover:border-border-strong hover:bg-hover"
				onClick={(event) => onCreate(event.currentTarget)}
			>
				{t("bots.page.create")}
			</button>
		</div>
	);
}

/** 左侧导航「Bot」页：全局名册（不依赖当前会话）+ 详情与工作记录 / 编辑表单。 */
export function BotsView() {
	const t = useT();
	const cwd = useSessionsStore((s) => s.cwd);
	const rows = useBotsStore((s) => s.rows);
	const selectedKey = useBotsStore((s) => s.selectedKey);
	const lastRuns = useBotsStore((s) => s.lastRuns);
	const waiting = useBotWaitingCounts(rows);
	const editor = useBotEditor(cwd);
	const selected = rows.find((row) => row.key === selectedKey);
	useModelPrefs();
	useEffect(() => {
		void useBotsStore.getState().load(cwd);
	}, [cwd]);

	return (
		<PageShell testId="bots-view">
			<PageHeader title={t("bots.page.title")} description={t("bots.page.subtitle")} />
			<SigningNotice onReset={() => void editor.reload()} />
			<div className="mt-4 flex rounded-xl border border-border bg-surface">
				<RosterColumn
					rows={rows}
					waiting={waiting}
					onCreate={(from) => editor.open({ mode: "new", detail: null }, from)}
				/>
				<div className="flex min-w-0 flex-1 flex-col">
					{editor.error && (
						<p className="px-6 pt-3 text-[12px] text-err" role="alert">
							{editor.error}
						</p>
					)}
					<div hidden={!!editor.editor}>
						{selected ? (
							<BotDetailPane
								key={selected.key}
								row={selected}
								waiting={waiting[selected.key] ?? 0}
								lastRun={lastRuns[selected.key]}
								onAction={editor.onAction}
								onChanged={() => void editor.reload()}
							/>
						) : (
							<p className="px-6 py-5 text-[13px] text-ink-faint">{t("bots.page.selectHint")}</p>
						)}
					</div>
					{editor.editor && (
						<BotEditForm
							key={`${editor.editor.mode}:${editor.editor.detail?.id ?? "new"}`}
							mode={editor.editor.mode}
							detail={editor.editor.detail}
							onSaved={(saved) => void editor.onSaved(saved)}
							onCancel={editor.close}
							onCopy={() => editor.editor?.detail && void editor.copy(editor.editor.detail)}
							onDeleted={() => void editor.onDeleted()}
						/>
					)}
				</div>
			</div>
		</PageShell>
	);
}
