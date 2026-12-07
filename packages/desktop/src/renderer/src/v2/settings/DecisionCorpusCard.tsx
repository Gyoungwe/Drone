import type { DecisionCorpusExportMode, DecisionCorpusStats } from "@drone/shared";
import { useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import type { useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { EditorialModal, MetaTag, Switch, V2Button } from "../primitives";
import { SettingRow } from "./parts";

type T = ReturnType<typeof useT>;
const DM = "settings.v2.modelPicker.decisionModel" as const;

const EMPTY_STATS: DecisionCorpusStats = {
	total: 0,
	withTeacher: 0,
	withOutcome: 0,
	byQuestion: {},
};

const failToast = (error: unknown) =>
	pushToast("error", "contextMenu.failed", error instanceof Error ? error.message : String(error));

function useDecisionCorpusState(busy: boolean, t: T) {
	const [stats, setStats] = useState<DecisionCorpusStats>(EMPTY_STATS);
	const [working, setWorking] = useState(false);
	const [confirmClearOpen, setConfirmClearOpen] = useState(false);
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		const pi = getPi();
		if (typeof pi.getDecisionCorpusStats === "function") {
			void Promise.resolve()
				.then(() => pi.getDecisionCorpusStats())
				.then((next) => {
					if (mountedRef.current) setStats(next);
				})
				.catch((error) => {
					if (mountedRef.current) failToast(error);
				});
		}
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const onExport = (mode: DecisionCorpusExportMode) => {
		if (busy || working) return;
		setWorking(true);
		void getPi()
			.exportDecisionCorpus(mode)
			.then((res) => {
				if (mountedRef.current && !res.canceled) {
					pushToast("info", `${DM}.corpusExportedToast`, t(`${DM}.corpusStatTotal`, { count: res.count }));
				}
			})
			.catch((error) => {
				if (mountedRef.current) failToast(error);
			})
			.finally(() => {
				if (mountedRef.current) setWorking(false);
			});
	};

	const onConfirmClear = () => {
		if (busy || working) return;
		setConfirmClearOpen(false);
		setWorking(true);
		void getPi()
			.clearDecisionCorpus()
			.then((res) => {
				if (!mountedRef.current) return;
				setStats(EMPTY_STATS);
				pushToast("info", `${DM}.corpusClearedToast`, t(`${DM}.corpusStatTotal`, { count: res.cleared }));
			})
			.catch((error) => {
				if (mountedRef.current) failToast(error);
			})
			.finally(() => {
				if (mountedRef.current) setWorking(false);
			});
	};

	return { stats, working, confirmClearOpen, setConfirmClearOpen, onExport, onConfirmClear };
}

/**
 * Local scrubbed Jev corpus capture toggle, live stats, export (full vs open/outcome subset),
 * and EditorialModal-confirmed clear action. Intentionally has no separate teacher model picker.
 */
export function DecisionCorpusCard({
	corpusCaptureEnabled,
	busy,
	onToggleCapture,
	t,
}: {
	corpusCaptureEnabled: boolean;
	busy: boolean;
	onToggleCapture: (enabled: boolean) => void;
	t: T;
}) {
	const { stats, working, confirmClearOpen, setConfirmClearOpen, onExport, onConfirmClear } =
		useDecisionCorpusState(busy, t);
	const disabled = busy || working;

	return (
		<>
			<SettingRow
				title={t(`${DM}.corpusTitle`)}
				hint={t(`${DM}.corpusHint`)}
				testId="v2-dm-corpus-card"
				control={
					<Switch
						checked={corpusCaptureEnabled}
						disabled={disabled}
						aria-label={t(`${DM}.corpusTitle`)}
						data-testid="v2-dm-corpus-switch"
						onCheckedChange={onToggleCapture}
					/>
				}
			>
				<div className="v2-dm-corpus-stats" data-testid="v2-dm-corpus-stats">
					<MetaTag testId="v2-dm-corpus-total">{t(`${DM}.corpusStatTotal`, { count: stats.total })}</MetaTag>
					<MetaTag testId="v2-dm-corpus-teacher">
						{t(`${DM}.corpusStatTeacher`, { count: stats.withTeacher })}
					</MetaTag>
					<MetaTag testId="v2-dm-corpus-outcome">
						{t(`${DM}.corpusStatOutcome`, { count: stats.withOutcome })}
					</MetaTag>
				</div>
				<div className="v2-dm-corpus-actions">
					<V2Button
						variant="secondary"
						size="sm"
						data-testid="v2-dm-corpus-export-all"
						disabled={disabled || stats.total === 0}
						onClick={() => onExport("all")}
					>
						{t(`${DM}.corpusExportAll`)}
					</V2Button>
					<V2Button
						variant="secondary"
						size="sm"
						data-testid="v2-dm-corpus-export-clean"
						disabled={disabled || stats.total === 0}
						onClick={() => onExport("clean-open")}
					>
						{t(`${DM}.corpusExportCleanOpen`)}
					</V2Button>
					<V2Button
						variant="secondary"
						size="sm"
						data-testid="v2-dm-corpus-clear"
						disabled={disabled || stats.total === 0}
						onClick={() => setConfirmClearOpen(true)}
					>
						{t(`${DM}.corpusClear`)}
					</V2Button>
				</div>
			</SettingRow>
			<EditorialModal
				open={confirmClearOpen}
				onClose={() => setConfirmClearOpen(false)}
				role="alertdialog"
				tone="warn"
				size="sm"
				blockEnter
				title={t(`${DM}.corpusClearTitle`)}
				testId="v2-dm-corpus-clear-modal"
				actions={[
					{
						label: t(`${DM}.corpusCancel`),
						variant: "secondary",
						autoFocus: true,
						testId: "v2-dm-corpus-clear-cancel",
						onClick: () => setConfirmClearOpen(false),
					},
					{
						label: t(`${DM}.corpusClearConfirm`),
						variant: "destructive",
						testId: "v2-dm-corpus-clear-confirm",
						onClick: onConfirmClear,
					},
				]}
			>
				<p className="v2-dm-corpus-modal-body">{t(`${DM}.corpusClearBody`)}</p>
			</EditorialModal>
		</>
	);
}
