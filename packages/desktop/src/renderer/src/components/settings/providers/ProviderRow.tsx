import type { ProviderInfo } from "@drone/shared";
import { useState } from "react";
import { useT } from "../../../i18n";
import { useProviderLoginStore } from "../../../stores/provider-login";
import { useSettingsStore } from "../../../stores/settings";
import { EditIcon, ExpandArrowIcon, LoginIcon, TestIcon, TrashIcon } from "../../icons";
import { Switch } from "../../ui/Switch";
import { Tooltip } from "../../ui/Tooltip";
import { BuiltinProviderEditForm } from "./BuiltinProviderEditForm";
import { CustomProviderEditForm } from "./CustomProviderForm";
import { ProviderVendorIcon } from "./ProviderVendorIcon";

const EMPTY_MODEL_IDS: string[] = [];

/** 图标操作按钮：图标无文字，Tooltip + aria-label 必需（ProvidersPanel 刷新按钮复用） */
export function IconAction({
	label,
	align,
	danger,
	disabled,
	onClick,
	children,
}: {
	label: string;
	/** 透传给 Tooltip：靠滚动容器右缘的按钮用 "end"，居中气泡会向右溢出被裁 */
	align?: "center" | "end";
	danger?: boolean;
	disabled?: boolean;
	onClick: () => void;
	children: React.ReactNode;
}) {
	return (
		<Tooltip label={label} align={align}>
			<button
				type="button"
				aria-label={label}
				disabled={disabled}
				className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors disabled:opacity-40 ${
					danger
						? "text-ink-dim hover:bg-err/10 hover:text-err"
						: "text-ink-dim hover:bg-hover hover:text-ink"
				}`}
				onClick={onClick}
			>
				{children}
			</button>
		</Tooltip>
	);
}

/** 单个 Provider：配置状态徽章 + 图标操作（测试 / 登录（oauth·api_key 交互） / 填 Key / 删除 / 移除凭证） */
export function ProviderRow({ provider }: { provider: ProviderInfo }) {
	const t = useT();
	const removeCredential = useSettingsStore((s) => s.removeCredential);
	const removeCustom = useSettingsStore((s) => s.removeCustom);
	const test = useSettingsStore((s) => s.test);
	const startLogin = useProviderLoginStore((s) => s.startProviderLogin);
	const loginActive = useProviderLoginStore((s) => s.login !== null);
	const testResult = useSettingsStore((s) => s.testResults[provider.id]);
	const hiddenModelIds = useSettingsStore((s) => s.modelPrefs?.hiddenModels[provider.id] ?? EMPTY_MODEL_IDS);
	const setModelHidden = useSettingsStore((s) => s.setModelHidden);
	const setModelsHidden = useSettingsStore((s) => s.setModelsHidden);
	/** 批量开关三态：全可见 / 全隐藏 / 部分隐藏（中间态点击 = 一键全隐藏，方便先藏再挑） */
	const hiddenCount = provider.models.filter((m) => hiddenModelIds.includes(m.id)).length;
	const allVisible = hiddenCount === 0;
	const allHidden = hiddenCount > 0 && hiddenCount === provider.models.length;
	const mixed = !allVisible && !allHidden;
	/** 全字段编辑 vs 端点覆写：有落盘的自定义模型定义或全新 id 走全字段；
	 * 纯 baseUrl 覆写（内置 id、无自定义模型）永远走端点覆写表单——防止保存后同一按钮换表单的跳变 */
	const fullEdit =
		provider.custom && (!provider.overridesBuiltin || (provider.customModels?.length ?? 0) > 0);
	const [editing, setEditing] = useState(false);
	const [modelsOpen, setModelsOpen] = useState(false);
	const isRetiredAntigravity = provider.id === "google-antigravity" && !provider.custom;

	return (
		<li className="py-3">
			<div className="flex items-center gap-3">
				<ProviderVendorIcon providerId={provider.id} name={provider.name} baseUrl={provider.baseUrl} />
				<div className="min-w-0 flex-1">
					<div className="flex items-center gap-2">
						<span className="truncate text-[13px] font-medium text-ink">{provider.name}</span>
						{provider.overridesBuiltin ? (
							<span className="rounded bg-hover px-2 py-0.5 text-xs text-ink-dim">
								{t("settings.providers.overrideBuiltin")}
							</span>
						) : provider.custom ? (
							<span className="rounded bg-hover px-2 py-0.5 text-xs text-ink-dim">
								{t("settings.providers.custom")}
							</span>
						) : null}
					</div>
					{isRetiredAntigravity ? (
						<p className="mt-1 text-[11px] leading-relaxed text-ink-dim">
							{t("settings.providers.antigravityPi17Hint")}
						</p>
					) : (
						<div className="mt-0.5 flex items-center gap-1 text-[11px] text-ink-faint">
							{provider.overridesBuiltin && provider.baseUrl && (
								<span className="mr-1 max-w-[220px] truncate text-xs text-ink-dim" title={provider.baseUrl}>
									→ {provider.baseUrl}
								</span>
							)}
							{provider.configured ? (
								<button
									type="button"
									className="flex items-center gap-1 rounded hover:text-ink"
									onClick={() => setModelsOpen((open) => !open)}
									aria-expanded={modelsOpen}
								>
									{t("settings.providers.modelCount", { count: provider.models.length })}
									<ExpandArrowIcon className={`transition-transform ${modelsOpen ? "rotate-90" : ""}`} />
								</button>
							) : (
								<span>{t("settings.providers.modelCount", { count: provider.models.length })}</span>
							)}
							{provider.configured && provider.authLabel ? ` · ${provider.authLabel}` : ""}
						</div>
					)}
				</div>
				{isRetiredAntigravity ? (
					<span className="shrink-0 rounded-full border border-border bg-surface px-3 py-1 text-[11px] font-medium text-ink-dim">
						{t("settings.providers.antigravityPi17")}
					</span>
				) : (
					<>
						<span
							className={`mr-1 shrink-0 rounded-full px-2 py-0.5 text-xs ${
								provider.configured ? "bg-ok/10 text-ok" : "bg-hover text-ink-faint"
							}`}
						>
							{provider.configured
								? t("settings.providers.configured")
								: t("settings.providers.unconfigured")}
						</span>
						{provider.configured && (
							<IconAction
								label={t("settings.providers.test")}
								disabled={testResult === "testing"}
								onClick={() => void test(provider.id)}
							>
								{testResult === "testing" ? (
									<span className="h-3 w-3 animate-spin rounded-full border-[1.5px] border-current border-t-transparent" />
								) : (
									<TestIcon />
								)}
							</IconAction>
						)}
						{!provider.custom && (provider.oauth || provider.apiKeyLogin) && (
							<IconAction
								label={
									provider.oauth
										? (provider.oauth.loginLabel ?? t("settings.providers.login"))
										: t("settings.providers.loginApiKey")
								}
								disabled={loginActive}
								onClick={() => void startLogin(provider)}
							>
								<LoginIcon />
							</IconAction>
						)}
						<IconAction
							label={fullEdit ? t("settings.providers.editCustom") : t("settings.providers.builtinEdit")}
							onClick={() => setEditing((v) => !v)}
						>
							<EditIcon />
						</IconAction>
						{provider.custom ? (
							<IconAction label={t("common.delete")} danger onClick={() => void removeCustom(provider.id)}>
								<TrashIcon />
							</IconAction>
						) : (
							provider.configured &&
							provider.authSource === "stored" && (
								<IconAction
									label={t("settings.providers.removeCredential")}
									danger
									onClick={() => void removeCredential(provider.id)}
								>
									<TrashIcon />
								</IconAction>
							)
						)}
						<Tooltip
							label={
								allHidden
									? t("settings.providers.showAllModels", { name: provider.name })
									: t("settings.providers.hideAllModels", { name: provider.name })
							}
							align="end"
						>
							<Switch
								checked={allVisible}
								indeterminate={mixed}
								disabled={provider.models.length === 0}
								onCheckedChange={() =>
									void setModelsHidden(
										provider.id,
										provider.models.map((m) => m.id),
										!allHidden,
									)
								}
								aria-label={
									allHidden
										? t("settings.providers.showAllModels", { name: provider.name })
										: t("settings.providers.hideAllModels", { name: provider.name })
								}
							/>
						</Tooltip>
					</>
				)}
			</div>
			{testResult && testResult !== "testing" && (
				<p
					className={`mt-2 rounded-lg px-3 py-2 text-xs ${
						testResult.ok ? "bg-ok/10 text-ok" : "bg-err/10 text-err"
					}`}
				>
					{testResult.ok
						? t("settings.providers.testOk", { modelId: testResult.modelId ?? "" })
						: t("settings.providers.testFailed", { error: testResult.error ?? "" })}
				</p>
			)}
			{provider.configured && modelsOpen && provider.models.length > 0 && (
				<div className="mt-2 rounded-lg bg-hover/60 px-3 py-2">
					<p className="mb-1 text-[11px] font-medium text-ink-faint">
						{t("settings.providers.modelVisibility")}
					</p>
					<ul className="space-y-0.5">
						{provider.models.map((model) => {
							const visible = !hiddenModelIds.includes(model.id);
							return (
								<li key={model.id}>
									<div className="flex items-center gap-2 rounded px-1 py-1 text-xs text-ink-dim hover:bg-surface">
										<span className="min-w-0 flex-1 truncate">{model.name}</span>
										<Switch
											checked={visible}
											onCheckedChange={(nextVisible) =>
												void setModelHidden(provider.id, model.id, !nextVisible)
											}
										/>
									</div>
								</li>
							);
						})}
					</ul>
				</div>
			)}
			{editing && (
				<div className="mt-2">
					{fullEdit ? (
						<CustomProviderEditForm provider={provider} onDone={() => setEditing(false)} />
					) : (
						<BuiltinProviderEditForm provider={provider} onDone={() => setEditing(false)} />
					)}
				</div>
			)}
		</li>
	);
}
