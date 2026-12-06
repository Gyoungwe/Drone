import type { ProviderInfo, ProviderTestResult } from "@drone/shared";
import { ProviderVendorIcon } from "../../components/settings/providers/ProviderVendorIcon";
import { type Language, type MessageKey, useI18nStore, useT } from "../../i18n";
import { localizeRuntimeMessage } from "../../i18n/localize-runtime-message";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { startProviderLoginAndCheck } from "./ProviderAuthSection";
import { type ChipTone, StatusChip, StreamBar } from "./parts";
import { checkPhase, checkProvider, useProviderChecks } from "./provider-checks";
import { supportsInteractiveLogin } from "./provider-editor";

type T = ReturnType<typeof useT>;
type TestState = ProviderTestResult | "testing" | undefined;

/** 状态标签：检测中 → 检测结果 → 是否已有凭证 */
export function providerStatus(provider: ProviderInfo, test: TestState): { tone: ChipTone; key: MessageKey } {
	if (test === "testing") return { tone: "working", key: "settings.v2.providers.testing" };
	if (test?.ok) return { tone: "ok", key: "settings.v2.providers.connected" };
	if (test && !test.ok) return { tone: "err", key: "settings.v2.providers.failed" };
	return provider.configured
		? { tone: "ok", key: "settings.v2.providers.configured" }
		: { tone: "idle", key: "settings.v2.providers.off" };
}

function hintFor(provider: ProviderInfo, t: T, language: Language): string {
	if (provider.custom) return `${t("settings.v2.providers.customHint")} · ${provider.baseUrl ?? ""}`;
	if (provider.oauth) {
		return provider.oauth.loginLabel
			? localizeRuntimeMessage(provider.oauth.loginLabel, language)
			: t("settings.v2.providers.oauthHint");
	}
	if (provider.apiKeyLogin) return t("settings.v2.providers.cloudAuthHint");
	if (provider.baseUrl) return `${t("settings.v2.providers.relayHint")} · ${provider.baseUrl}`;
	return t("settings.v2.providers.officialHint");
}

/** 实际回复的模型显示名（找不到就用 id） */
function modelLabel(provider: ProviderInfo, modelId: string | undefined): string | undefined {
	if (!modelId) return undefined;
	return provider.models.find((m) => m.id === modelId)?.name ?? modelId;
}

/** 进行态 → 完成态：检测中「正在检测连通…」+ 流光；成功点亮绿点「连通正常 · X 已回复 · N ms」；失败给原因 */
function CheckLine({ provider, test, t }: { provider: ProviderInfo; test: TestState; t: T }) {
	const language = useI18nStore((s) => s.language);
	const ms = useProviderChecks((s) => s.latency[provider.id]);
	const phase = checkPhase(test);
	if (phase === "idle") {
		const hint = hintFor(provider, t, language);
		return (
			<div className="v2-set-row-hint truncate" title={hint}>
				{hint}
			</div>
		);
	}
	if (phase === "testing")
		return (
			<>
				<div className="v2-set-row-hint">{t("settings.v2.providers.checking")}</div>
				<StreamBar active />
			</>
		);
	if (test === "testing" || !test) return null;
	if (!test.ok)
		return (
			<div className="v2-prov-result is-fail" role="alert">
				<span className="v2-prov-result-dot" aria-hidden="true" />
				<span>
					{t("settings.v2.providers.failReason", {
						error: test.error ? localizeRuntimeMessage(test.error, language) : "",
					})}
				</span>
			</div>
		);
	const model = modelLabel(provider, test.modelId);
	return (
		<div className="v2-prov-result is-ok" role="status" data-testid="v2-provider-ok">
			<span className="v2-prov-result-dot" aria-hidden="true" />
			<span>
				{model
					? t("settings.v2.providers.okReply", { model, ms: ms ?? "—" })
					: t("settings.v2.providers.ok", { ms: ms ?? "—" })}
			</span>
		</div>
	);
}

/** 一行提供商：厂商图标 + 名称 + 状态与认证来源 / 进行态或完成态 / 登录·重登·测试·编辑 */
export function ProviderRow({
	provider,
	onEdit,
}: {
	provider: ProviderInfo;
	onEdit: (provider: ProviderInfo) => void;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const test = useSettingsStore((s) => s.testResults[provider.id]);
	const status = providerStatus(provider, test);
	const phase = checkPhase(test);
	const authLabel = provider.authLabel ? localizeRuntimeMessage(provider.authLabel, language) : undefined;
	const fail = (error: unknown) =>
		pushToast("error", "contextMenu.failed", error instanceof Error ? error.message : String(error));
	const canLogin = supportsInteractiveLogin(provider);
	const needsLogin = canLogin && !provider.configured;
	// 已配置的交互登录提供商始终可重登 / 切换账号（Antigravity 本机登录态的 authSource 不是 "oauth"）
	const showRelogin = canLogin && provider.configured;
	const startLogin = () => void startProviderLoginAndCheck(provider).catch(fail);

	return (
		<div className="v2-set-row v2-prov-row" data-testid={`v2-provider-${provider.id}`}>
			<span className="v2-prov-icon">
				<ProviderVendorIcon providerId={provider.id} name={provider.name} baseUrl={provider.baseUrl} />
			</span>
			<div className="v2-set-row-main">
				<div className="v2-set-row-title">
					<span className="min-w-0 truncate">{provider.name}</span>
					<span key={status.key} className={`v2-prov-chip is-${status.tone}`}>
						<StatusChip tone={status.tone}>{t(status.key)}</StatusChip>
					</span>
					{provider.configured && authLabel && (
						<span
							className="v2-prov-auth-badge"
							title={authLabel}
							data-testid={`v2-provider-auth-${provider.id}`}
						>
							{authLabel}
						</span>
					)}
				</div>
				<CheckLine provider={provider} test={test} t={t} />
			</div>
			<div className="v2-set-row-control">
				{needsLogin ? (
					<button type="button" className="v2-set-btn is-primary" onClick={startLogin}>
						{t("settings.v2.providers.login")}
					</button>
				) : (
					<>
						{showRelogin && (
							<button
								type="button"
								className={`v2-set-btn${phase === "fail" ? " is-primary" : ""}`}
								onClick={startLogin}
							>
								{t("settings.v2.providers.relogin")}
							</button>
						)}
						<button
							type="button"
							className="v2-set-btn"
							disabled={test === "testing" || !provider.configured}
							onClick={() => void checkProvider(provider.id).catch(fail)}
						>
							{t("settings.v2.providers.test")}
						</button>
					</>
				)}
				<button
					type="button"
					className={`v2-set-btn${phase === "fail" && !showRelogin ? " is-primary" : ""}`}
					onClick={() => onEdit(provider)}
				>
					{t("settings.v2.providers.edit")}
				</button>
			</div>
		</div>
	);
}
