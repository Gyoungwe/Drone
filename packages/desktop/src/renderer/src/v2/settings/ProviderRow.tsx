import type { ProviderInfo, ProviderTestResult } from "@drone/shared";
import { ProviderVendorIcon } from "../../components/settings/providers/ProviderVendorIcon";
import { type MessageKey, useT } from "../../i18n";
import { useProviderLoginStore } from "../../stores/provider-login";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { type ChipTone, StatusChip, StreamBar } from "./parts";
import { checkPhase, checkProvider, useProviderChecks } from "./provider-checks";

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

/** 订阅登录（OAuth）走登录流程；其余在编辑弹窗里填端点与密钥 */
const usesLogin = (p: ProviderInfo) => Boolean(p.oauth);

function hintFor(provider: ProviderInfo, t: T): string {
	if (provider.custom) return `${t("settings.v2.providers.customHint")} · ${provider.baseUrl ?? ""}`;
	if (usesLogin(provider)) return provider.oauth?.loginLabel ?? t("settings.v2.providers.oauthHint");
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
	const ms = useProviderChecks((s) => s.latency[provider.id]);
	const phase = checkPhase(test);
	if (phase === "idle") return <div className="v2-set-row-hint">{hintFor(provider, t)}</div>;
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
				<span>{t("settings.v2.providers.failReason", { error: test.error ?? "" })}</span>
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

/** 一行提供商：厂商图标 + 名称 + 状态 / 进行态或完成态 / 测试 · 编辑（订阅型未登录时为登录） */
export function ProviderRow({
	provider,
	onEdit,
}: {
	provider: ProviderInfo;
	onEdit: (provider: ProviderInfo) => void;
}) {
	const t = useT();
	const test = useSettingsStore((s) => s.testResults[provider.id]);
	const startLogin = useProviderLoginStore((s) => s.startProviderLogin);
	const status = providerStatus(provider, test);
	const fail = (error: unknown) =>
		pushToast("error", "contextMenu.failed", error instanceof Error ? error.message : String(error));
	const needsLogin = usesLogin(provider) && !provider.configured;
	return (
		<div className="v2-set-row v2-prov-row" data-testid={`v2-provider-${provider.id}`}>
			<span className="v2-prov-icon">
				<ProviderVendorIcon providerId={provider.id} name={provider.name} baseUrl={provider.baseUrl} />
			</span>
			<div className="v2-set-row-main">
				<div className="v2-set-row-title">
					<span>{provider.name}</span>
					<span key={status.key} className={`v2-prov-chip is-${status.tone}`}>
						<StatusChip tone={status.tone}>{t(status.key)}</StatusChip>
					</span>
				</div>
				<CheckLine provider={provider} test={test} t={t} />
			</div>
			<div className="v2-set-row-control">
				{needsLogin ? (
					<button type="button" className="v2-set-btn" onClick={() => void startLogin(provider).catch(fail)}>
						{t("settings.v2.providers.login")}
					</button>
				) : (
					<button
						type="button"
						className="v2-set-btn"
						disabled={test === "testing" || !provider.configured}
						onClick={() => void checkProvider(provider.id).catch(fail)}
					>
						{t("settings.v2.providers.test")}
					</button>
				)}
				<button
					type="button"
					className={`v2-set-btn${checkPhase(test) === "fail" ? " is-primary" : ""}`}
					onClick={() => onEdit(provider)}
				>
					{t("settings.v2.providers.edit")}
				</button>
			</div>
		</div>
	);
}
