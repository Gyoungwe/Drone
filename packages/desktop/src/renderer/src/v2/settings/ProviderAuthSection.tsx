import type { ProviderInfo } from "@drone/shared";
import { ProviderVendorIcon } from "../../components/settings/providers/ProviderVendorIcon";
import { useT } from "../../i18n";
import { providerDisplayName, providerLoginLabel } from "../../i18n/provider-labels";
import { useProviderLoginStore } from "../../stores/provider-login";
import { checkProvider, useSettingsStore } from "../../stores/settings";
import { FilterPillGroup, StatusChip, V2Button } from "../primitives";
import { isPureOAuthProvider } from "./provider-editor";

/** 发起官方 OAuth / 云账号交互登录；登录并刷新凭证成功后自动跑一次连通检测 */
export async function startProviderLoginAndCheck(provider: ProviderInfo): Promise<void> {
	const prevProviders = useSettingsStore.getState().providers;
	const outcome = (await useProviderLoginStore.getState().startProviderLogin(provider)) as
		| boolean
		| undefined;
	if (outcome === false || useProviderLoginStore.getState().login?.error) return;
	const nextProviders = useSettingsStore.getState().providers;
	const updated = nextProviders.find((p) => p.id === provider.id);
	if ((outcome === true || nextProviders !== prevProviders) && updated?.configured) {
		await checkProvider(provider.id);
	}
}

/** 编辑弹窗顶部的官方账号 / 云认证一键登录区块 */
export function ProviderAuthCard({
	provider,
	disabled,
	onLogin,
}: {
	provider: ProviderInfo;
	disabled?: boolean;
	onLogin: (provider: ProviderInfo) => void;
}) {
	const t = useT();
	const isOAuth = Boolean(provider.oauth);
	const pureOAuth = isPureOAuthProvider(provider);
	const title = isOAuth
		? t("settings.v2.providers.oauthSectionTitle")
		: t("settings.v2.providers.cloudAuthSectionTitle");
	const hint = provider.oauth
		? providerLoginLabel(provider.id, provider.oauth.loginLabel, t)
		: t("settings.v2.providers.cloudAuthHint");
	const ultraConnectedLabel =
		provider.id === "google-ai-ultra" && provider.configured
			? t("settings.v2.providers.googleAiUltraConnected")
			: undefined;
	const badgeText =
		ultraConnectedLabel ??
		provider.authLabel ??
		(provider.configured ? t("settings.v2.providers.signedIn") : t("settings.v2.providers.notSignedIn"));
	const actionLabel = provider.configured
		? t("settings.v2.providers.reloginOrSwitch")
		: isOAuth
			? t("settings.v2.providers.loginWithOfficial")
			: t("settings.v2.providers.loginWithCloud");

	return (
		<div className="v2-prov-auth-card" data-testid="v2-provider-auth-card">
			<div className="v2-prov-auth-head">
				<span className="v2-prov-auth-title">{title}</span>
				<span className="min-w-0 max-w-[240px] truncate" title={badgeText}>
					<StatusChip tone={provider.configured ? "ok" : "idle"}>{badgeText}</StatusChip>
				</span>
			</div>
			<p className="v2-prov-auth-hint">{hint}</p>
			<div className="v2-prov-auth-actions">
				<V2Button variant="primary" size="sm" disabled={disabled} onClick={() => onLogin(provider)}>
					{actionLabel}
				</V2Button>
			</div>
			{pureOAuth && <p className="v2-prov-auth-note">{t("settings.v2.providers.pureOAuthNote")}</p>}
		</div>
	);
}

/** 未配置官方 OAuth / 云认证提供商的快捷登录胶囊栏（免去在 40+ 列表中翻找） */
export function OAuthQuickBar({
	providers,
	onLogin,
}: {
	providers: readonly ProviderInfo[];
	onLogin: (provider: ProviderInfo) => void;
}) {
	const t = useT();
	if (providers.length === 0) return null;
	return (
		<div className="v2-prov-quick" data-testid="v2-oauth-quick-bar">
			<div className="v2-prov-quick-label">{t("settings.v2.providers.quickOAuthLabel")}</div>
			<FilterPillGroup
				mode="multi"
				className="v2-prov-quick-list"
				ariaLabel={t("settings.v2.providers.quickOAuthLabel")}
				items={providers.map((provider) => {
					const name = providerDisplayName(provider.id, provider.name, t);
					return {
						id: provider.id,
						active: false,
						title: t("settings.v2.providers.quickLoginAria", { name }),
						label: (
							<span className="inline-flex items-center gap-1" data-testid={`v2-oauth-quick-${provider.id}`}>
								<span className="v2-prov-quick-icon" aria-hidden="true">
									<ProviderVendorIcon
										providerId={provider.id}
										name={provider.name}
										baseUrl={provider.baseUrl}
									/>
								</span>
								<span>{name}</span>
							</span>
						),
					};
				})}
				onToggle={(id) => {
					const found = providers.find((p) => p.id === id);
					if (found) onLogin(found);
				}}
			/>
		</div>
	);
}
