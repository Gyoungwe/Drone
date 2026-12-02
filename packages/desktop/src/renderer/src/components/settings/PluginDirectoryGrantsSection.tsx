import type { PluginDirectoryGrant } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";

/**
 * Directories the host remembers for plugins, one row per plugin and category,
 * each revocable.  Given a plugin, only that plugin's grants are shown.
 */
export function PluginDirectoryGrantsSection({ pluginId }: { pluginId?: string } = {}) {
	const t = useT();
	const [grants, setGrants] = useState<PluginDirectoryGrant[]>([]);
	const [error, setError] = useState<string | null>(null);
	const load = useCallback(() => {
		void getPi()
			.listPluginDirectoryGrants()
			.then(
				(all) => setGrants(pluginId ? all.filter((grant) => grant.pluginId === pluginId) : all),
				() => setGrants([]),
			);
	}, [pluginId]);
	useEffect(load, [load]);

	const revoke = async ({ pluginId, kind }: PluginDirectoryGrant) => {
		setError(null);
		try {
			await getPi().revokePluginDirectoryGrant({ pluginId, kind });
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : String(failure));
		}
		load();
	};

	if (grants.length === 0) return null;
	return (
		<div className={pluginId ? "mt-3" : undefined}>
			<div className="flex items-baseline justify-between gap-2">
				<h3 className="text-[12px] font-medium text-ink-2">{t("settings.uiPlugins.directoryGrantsTitle")}</h3>
			</div>
			{!pluginId && (
				<p className="mt-0.5 text-[11px] leading-relaxed text-ink-faint">
					{t("settings.uiPlugins.directoryGrantsHint")}
				</p>
			)}
			{error && <p className="mt-1 text-[11px] text-danger">{error}</p>}
			<div className="mt-2 flex flex-col gap-2">
				{grants.map((grant) => (
					<div
						key={`${grant.pluginId}\t${grant.kind}`}
						className="flex items-center justify-between gap-3 rounded-xl border border-border bg-canvas/60 px-3 py-2"
					>
						<div className="min-w-0 flex-1">
							<div className="truncate text-[12px] font-medium text-ink">
								{t(`settings.uiPlugins.directoryGrantKind.${grant.kind}`)}
							</div>
							{!pluginId && (
								<div className="mt-0.5 truncate text-[11px] text-ink-faint">
									<span className="font-mono">{grant.pluginId}</span>
								</div>
							)}
							{grant.paths.map((path) => (
								<div key={path} className="mt-0.5 truncate font-mono text-[11px] text-ink-dim" title={path}>
									{path}
								</div>
							))}
						</div>
						<button
							type="button"
							className="shrink-0 rounded-lg border border-border bg-surface px-3 py-1 text-[12px] text-ink-2 transition-colors hover:border-border-strong hover:bg-hover hover:text-ink"
							onClick={() => void revoke(grant)}
						>
							{t("settings.uiPlugins.directoryGrantRevoke")}
						</button>
					</div>
				))}
			</div>
		</div>
	);
}
