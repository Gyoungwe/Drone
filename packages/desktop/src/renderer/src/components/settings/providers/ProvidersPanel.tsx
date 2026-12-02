import type { ProviderInfo } from "@drone/shared";
import { useMemo, useState } from "react";
import { useT } from "../../../i18n";
import { useSettingsStore } from "../../../stores/settings";
import { pushToast } from "../../../stores/toasts";
import { RefreshIcon } from "../../icons";
import { CustomProviderForm } from "./CustomProviderForm";
import { LoginDialog } from "./LoginDialog";
import { IconAction, ProviderRow } from "./ProviderRow";

const MAINSTREAM_BUILTIN_IDS = new Set(["openai", "openai-codex", "anthropic", "google-antigravity"]);

const MAINSTREAM_ORDER: Record<string, number> = {
	openai: 0,
	"openai-codex": 1,
	anthropic: 2,
	"google-antigravity": 3,
};

function partitionProviders(providers: ProviderInfo[]): {
	primary: ProviderInfo[];
	otherConfigured: ProviderInfo[];
} {
	const primary: ProviderInfo[] = [];
	const otherConfigured: ProviderInfo[] = [];
	for (const provider of providers) {
		if (provider.custom || MAINSTREAM_BUILTIN_IDS.has(provider.id)) {
			primary.push(provider);
		} else if (provider.configured) {
			otherConfigured.push(provider);
		}
	}
	primary.sort((a, b) => {
		const ra = a.custom ? 10 : (MAINSTREAM_ORDER[a.id] ?? 5);
		const rb = b.custom ? 10 : (MAINSTREAM_ORDER[b.id] ?? 5);
		return ra !== rb ? ra - rb : a.name.localeCompare(b.name);
	});
	return { primary, otherConfigured };
}

/**
 * 模型与 Provider 配置（#24 #25 #26 #27 #28 重写）：
 * - 移除子代理/知识库内部工序标签页（#24）与后台审稿模型复选框（#28）；
 * - 收窄内置入口为 ChatGPT / Claude / Antigravity 与自定义 Provider（#26）；
 * - 刷新完成后给出内联已更新反馈与 Toast 提示（#27）。
 */
export function ProvidersPanel() {
	const t = useT();
	const providers = useSettingsStore((s) => s.providers);
	const loading = useSettingsStore((s) => s.loading);
	const refreshing = useSettingsStore((s) => s.refreshing);
	const refreshFromNetwork = useSettingsStore((s) => s.refreshProvidersFromNetwork);
	const error = useSettingsStore((s) => s.error);
	const [justRefreshed, setJustRefreshed] = useState(false);

	const { primary, otherConfigured } = useMemo(() => partitionProviders(providers), [providers]);

	const handleRefresh = async () => {
		setJustRefreshed(false);
		await refreshFromNetwork();
		const nextError = useSettingsStore.getState().error;
		if (nextError) {
			pushToast("error", "settings.providers.refreshFailed", nextError);
			return;
		}
		setJustRefreshed(true);
		pushToast("info", "settings.providers.refreshed");
		window.setTimeout(() => setJustRefreshed(false), 3000);
	};

	return (
		<div className="space-y-4">
			<div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-canvas/50 px-4 py-3">
				<p className="text-[12px] text-ink-dim">{t("settings.providers.catalogHint")}</p>
				<div className="flex shrink-0 items-center gap-2">
					{justRefreshed && (
						<span
							className="rounded-full bg-ok/10 px-2 py-0.5 text-[11px] font-medium text-ok"
							role="status"
							data-testid="providers-refreshed-badge"
						>
							✓ {t("settings.providers.refreshed")}
						</span>
					)}
					<IconAction
						label={t("settings.providers.refresh")}
						align="end"
						disabled={loading || refreshing}
						onClick={() => void handleRefresh()}
					>
						{refreshing ? (
							<span className="h-3 w-3 animate-spin rounded-full border-[1.5px] border-current border-t-transparent" />
						) : (
							<RefreshIcon />
						)}
					</IconAction>
				</div>
			</div>

			{error && <p className="rounded-xl bg-err/10 px-4 py-3 text-[12px] text-err">{error}</p>}

			{loading && providers.length === 0 ? (
				<p className="py-8 text-center text-[13px] text-ink-faint">{t("settings.loading")}</p>
			) : (
				<section className="rounded-xl border border-border bg-canvas/40 px-4">
					<ProviderList providers={primary} />
				</section>
			)}

			{otherConfigured.length > 0 && (
				<details className="rounded-xl border border-border bg-canvas/40 px-4 py-3">
					<summary className="cursor-pointer select-none text-[12px] font-medium text-ink-dim hover:text-ink">
						{t("settings.providers.otherConfigured", { count: otherConfigured.length })}
					</summary>
					<div className="mt-2">
						<ProviderList providers={otherConfigured} />
					</div>
				</details>
			)}

			<CustomProviderForm />
			<LoginDialog />
		</div>
	);
}

function ProviderList({ providers }: { providers: ProviderInfo[] }) {
	const t = useT();
	if (providers.length === 0) {
		return <p className="py-4 text-center text-[13px] text-ink-faint">{t("settings.providers.empty")}</p>;
	}
	return (
		<ul className="divide-y divide-border">
			{providers.map((provider) => (
				<ProviderRow key={provider.id} provider={provider} />
			))}
		</ul>
	);
}
