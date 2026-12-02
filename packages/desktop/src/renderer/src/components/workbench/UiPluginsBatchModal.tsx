import type { UiPluginInfo } from "@drone/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import { Button } from "../ui/Button";
import { EditorialModal } from "../ui/EditorialModal";
import { PromptKbd } from "../ui/PromptCard";

/**
 * UI 插件批量勾选启用弹窗（#32）：避免打开总开关时连续弹出多个插件权限框，
 * 让用户先一次性勾选要启用的插件，再只对已勾选插件生效。
 */
export function UiPluginsBatchModal({
	plugins,
	busy,
	onClose,
	onApply,
}: {
	plugins: readonly UiPluginInfo[];
	busy: boolean;
	onClose: () => void;
	onApply: (selectedNames: ReadonlySet<string>) => void;
}) {
	const t = useT();
	const selectable = plugins.filter((p) => !p.invalidReason && !p.buildError);
	const [selected, setSelected] = useState<Set<string>>(
		() => new Set(selectable.filter((p) => p.enabled).map((p) => p.name)),
	);

	const toggle = (name: string) => {
		setSelected((prev) => {
			const next = new Set(prev);
			if (next.has(name)) next.delete(name);
			else next.add(name);
			return next;
		});
	};

	const allChecked = selectable.length > 0 && selected.size === selectable.length;
	const toggleAll = () => {
		setSelected(allChecked ? new Set() : new Set(selectable.map((p) => p.name)));
	};

	return (
		<EditorialModal
			open
			title={t("skillsConnections.uiPluginsBatchTitle")}
			subtitle={t("skillsConnections.uiPluginsBatchHint")}
			tone="working"
			size="md"
			testId="ui-plugins-batch-dialog"
			onClose={onClose}
			footer={
				<>
					<Button size="sm" variant="ghost" className="mr-auto" onClick={toggleAll} disabled={busy}>
						{t(
							allChecked ? "skillsConnections.uiPluginsUnselectAll" : "skillsConnections.uiPluginsSelectAll",
						)}
					</Button>
					<Button size="sm" variant="secondary" onClick={onClose} disabled={busy}>
						{t("common.cancel")}
						<PromptKbd>Esc</PromptKbd>
					</Button>
					<Button size="sm" variant="primary" disabled={busy} onClick={() => onApply(selected)}>
						{busy
							? t("skillsConnections.repositoryWorking")
							: t("skillsConnections.uiPluginsBatchApply", { count: selected.size })}
					</Button>
				</>
			}
		>
			<ul className="divide-y divide-border rounded-xl border border-border bg-canvas/50">
				{plugins.map((plugin) => {
					const broken = Boolean(plugin.invalidReason || plugin.buildError);
					const checked = selected.has(plugin.name);
					return (
						<li key={plugin.name} className="px-3 py-2">
							<label
								className={`flex items-start gap-3 ${broken ? "cursor-not-allowed opacity-55" : "cursor-pointer"}`}
							>
								<input
									type="checkbox"
									className="mt-1 h-4 w-4 shrink-0 rounded border-border accent-[var(--color-ink)]"
									checked={checked}
									disabled={broken || busy}
									onChange={() => toggle(plugin.name)}
								/>
								<div className="min-w-0 flex-1">
									<div className="flex flex-wrap items-center gap-2">
										<span className="truncate text-[13px] font-medium text-ink">
											{plugin.displayName ?? plugin.name}
										</span>
										{plugin.version && (
											<span className="font-mono text-[11px] text-ink-faint">v{plugin.version}</span>
										)}
									</div>
									{plugin.description && (
										<p className="mt-0.5 text-[11px] text-ink-dim">{plugin.description}</p>
									)}
									{broken && (
										<p className="mt-0.5 text-[11px] text-err">{plugin.invalidReason ?? plugin.buildError}</p>
									)}
								</div>
							</label>
						</li>
					);
				})}
			</ul>
		</EditorialModal>
	);
}
