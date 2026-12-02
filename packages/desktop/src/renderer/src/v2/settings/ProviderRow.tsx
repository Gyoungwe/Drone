import type { ProviderInfo, ProviderTestResult } from "@drone/shared";
import { useState } from "react";
import { type MessageKey, useT } from "../../i18n";
import { useProviderLoginStore } from "../../stores/provider-login";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { type ChipTone, SettingRow, StatusChip, StreamBar } from "./parts";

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

/** 订阅登录（OAuth）走登录流程；API key 型（含 SDK 有交互式填 key 流程的）在行内填密钥 */
const usesLogin = (p: ProviderInfo) => Boolean(p.oauth);

function hintFor(provider: ProviderInfo, t: T): string {
	if (provider.custom) return `${t("settings.v2.providers.customHint")} · ${provider.baseUrl ?? ""}`;
	if (usesLogin(provider)) return provider.oauth?.loginLabel ?? t("settings.v2.providers.oauthHint");
	return t("settings.v2.providers.officialHint");
}

/** 官方 API key 型：可选兼容端点 + 密钥；保存后立刻测试连通 */
function KeyInputs({
	provider,
	baseUrl,
	apiKey,
	onBaseUrl,
	onApiKey,
}: {
	provider: ProviderInfo;
	baseUrl: string;
	apiKey: string;
	onBaseUrl: (v: string) => void;
	onApiKey: (v: string) => void;
}) {
	const t = useT();
	return (
		<div className="v2-set-inputs">
			<input
				className="v2-set-input"
				value={baseUrl}
				placeholder="Base URL"
				aria-label={`${provider.name} Base URL`}
				onChange={(e) => onBaseUrl(e.target.value)}
			/>
			<input
				className="v2-set-input"
				type="password"
				value={apiKey}
				placeholder={provider.configured ? t("settings.v2.providers.keepKey") : "API Key"}
				aria-label={`${provider.name} API Key`}
				onChange={(e) => onApiKey(e.target.value)}
			/>
		</div>
	);
}

async function saveThenTest(provider: ProviderInfo, baseUrl: string, apiKey: string): Promise<void> {
	const store = useSettingsStore.getState();
	if (baseUrl.trim()) await store.setProviderBaseUrl(provider.id, baseUrl.trim(), apiKey.trim() || undefined);
	else if (apiKey.trim()) await store.saveKey(provider.id, apiKey.trim());
	await useSettingsStore.getState().test(provider.id);
}

/** 一行提供商：名称 + 状态标签 / 说明 / （API key 型）端点与密钥输入 / 检测中流光；右侧动作按钮 */
export function ProviderRow({ provider }: { provider: ProviderInfo }) {
	const t = useT();
	const test = useSettingsStore((s) => s.testResults[provider.id]);
	const startLogin = useProviderLoginStore((s) => s.startProviderLogin);
	const [baseUrl, setBaseUrl] = useState("");
	const [apiKey, setApiKey] = useState("");
	const status = providerStatus(provider, test);
	const keyed = !provider.custom && !usesLogin(provider);
	const dirty = keyed && (baseUrl.trim() !== "" || apiKey.trim() !== "");
	const fail = (error: unknown) =>
		pushToast("error", "contextMenu.failed", error instanceof Error ? error.message : String(error));
	const act = () => {
		if (usesLogin(provider) && !provider.configured) return void startLogin(provider).catch(fail);
		if (!dirty) return void useSettingsStore.getState().test(provider.id);
		void saveThenTest(provider, baseUrl, apiKey)
			.then(() => setApiKey(""))
			.catch(fail);
	};
	const actionLabel =
		usesLogin(provider) && !provider.configured
			? t("settings.v2.providers.login")
			: dirty
				? t("settings.v2.providers.saveAndTest")
				: t("settings.v2.providers.test");
	return (
		<SettingRow
			testId={`v2-provider-${provider.id}`}
			title={
				<>
					<span>{provider.name}</span>
					<StatusChip tone={status.tone}>{t(status.key)}</StatusChip>
				</>
			}
			hint={test && test !== "testing" && !test.ok ? test.error : hintFor(provider, t)}
			control={
				<button type="button" className="v2-set-btn" disabled={test === "testing"} onClick={act}>
					{actionLabel}
				</button>
			}
		>
			{keyed && (
				<KeyInputs
					provider={provider}
					baseUrl={baseUrl}
					apiKey={apiKey}
					onBaseUrl={setBaseUrl}
					onApiKey={setApiKey}
				/>
			)}
			<StreamBar active={test === "testing"} />
		</SettingRow>
	);
}
