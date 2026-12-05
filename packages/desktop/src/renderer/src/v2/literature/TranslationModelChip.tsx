import "./literature.css";
import { type MouseEvent, useEffect, useMemo } from "react";
import { type ContextMenuGroups, useContextMenuStore } from "../../components/ui/ContextMenu";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { formatTranslationChipLabel, useTranslationModelStore } from "./translation-model-store";

/**
 * Compact translation model switcher chip for Literature & Knowledge reader toolbars.
 * Reads/writes the same `useTranslationModelStore` as Settings › Model providers › Translation model.
 */
export function TranslationModelChip() {
	const t = useT();
	const modelRef = useTranslationModelStore((s) => s.modelRef);
	const loaded = useTranslationModelStore((s) => s.loaded);
	const models = useSessionsStore((s) => s.models);

	useEffect(() => {
		if (!loaded)
			void useTranslationModelStore
				.getState()
				.load()
				.catch(() => undefined);
	}, [loaded]);

	const authedModels = useMemo(() => models.filter((m) => m.authed), [models]);
	const shortLabel = formatTranslationChipLabel(modelRef, authedModels, t("literature.modelAutoShort"));

	const openPicker = (event: MouseEvent<HTMLButtonElement>) => {
		const rect = event.currentTarget.getBoundingClientRect();
		const choose = (nextRef: string | null) => {
			void useTranslationModelStore
				.getState()
				.set(nextRef)
				.then((saved) => {
					const label = formatTranslationChipLabel(saved, authedModels, t("literature.modelAutoShort"));
					pushToast("info", "literature.modelSwitched", label);
				})
				.catch((error: unknown) => {
					pushToast("error", "contextMenu.failed", error instanceof Error ? error.message : String(error));
				});
		};

		const groups: ContextMenuGroups = [
			[
				{
					id: "translation-model-auto",
					label: t("literature.modelAuto"),
					checked: !modelRef,
					onSelect: () => choose(null),
				},
			],
		];
		if (authedModels.length > 0) {
			groups.push(
				authedModels.map((m) => {
					const ref = `${m.provider}/${m.id}`;
					return {
						id: `translation-model-${ref}`,
						label: m.label,
						hint: m.providerName,
						checked: modelRef === ref,
						onSelect: () => choose(ref),
					};
				}),
			);
		}
		useContextMenuStore.getState().open(rect.left, rect.bottom + 6, groups);
	};

	return (
		<button
			type="button"
			className="v2-cap-btn is-small v2-lit-model-chip"
			title={t("literature.modelChipHint")}
			aria-label={`${t("literature.modelChipPrefix")} · ${shortLabel}`}
			data-testid="lit-translation-model-chip"
			onClick={openPicker}
		>
			<span className="v2-lit-model-prefix">{t("literature.modelChipPrefix")}</span>
			<span className="v2-lit-model-sep" aria-hidden="true">
				·
			</span>
			<span className="v2-lit-model-name">{shortLabel}</span>
			<span className="v2-lit-model-caret" aria-hidden="true">
				▾
			</span>
		</button>
	);
}
