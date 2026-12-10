import type { LoginAuthPrompt } from "@drone/shared";
import { useEffect, useId, useRef, useState } from "react";
import { getPi } from "../../../api";
import { useI18nStore, useT } from "../../../i18n";
import { localizeRuntimeMessage } from "../../../i18n/localize-runtime-message";
import { providerDisplayName } from "../../../i18n/provider-labels";
import { isSafeHttpUrl, useProviderLoginStore } from "../../../stores/provider-login";
import { V2Button } from "../../../v2/primitives";
import { EditorialModal } from "../../ui/EditorialModal";

function openSafeExternal(url: string): void {
	if (!isSafeHttpUrl(url)) return;
	void getPi().openExternal(url);
}

function CopyButton({ value, label }: { value: string; label: string }) {
	const t = useT();
	const [copied, setCopied] = useState(false);
	const mountedRef = useRef(true);
	const timerRef = useRef<number | null>(null);
	useEffect(
		() => () => {
			mountedRef.current = false;
			if (timerRef.current !== null) window.clearTimeout(timerRef.current);
		},
		[],
	);
	const copy = () => {
		if (!navigator.clipboard?.writeText) return;
		void navigator.clipboard
			.writeText(value)
			.then(() => {
				if (!mountedRef.current) return;
				if (timerRef.current !== null) window.clearTimeout(timerRef.current);
				setCopied(true);
				timerRef.current = window.setTimeout(() => {
					timerRef.current = null;
					if (mountedRef.current) setCopied(false);
				}, 1800);
			})
			.catch(() => undefined);
	};
	return (
		<V2Button size="sm" variant="secondary" type="button" onClick={copy}>
			{copied ? t("settings.v2.providers.copied") : label}
		</V2Button>
	);
}

/**
 * 交互登录对话框：渲染 backend LoginService 桥接来的 AuthInteraction 事件。
 * 状态机：auth_url（自动开浏览器 + 手动粘贴兜底）/ device_code（验证码 + 复制 + SDK 轮询）/
 * select·text·manual_code 提示 / progress·info 状态行 / error 保留展示。
 * 覆盖两种形态：OAuth 订阅登录 + api_key 交互登录（如 Google Vertex 的 ADC/服务账号）。
 * SDK 提示文案为英文原文（provider 自带），对话框框架文案走 i18n。
 */
export function LoginDialog() {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const login = useProviderLoginStore((s) => s.login);
	const respond = useProviderLoginStore((s) => s.respondLoginPrompt);
	const cancel = useProviderLoginStore((s) => s.cancelProviderLogin);
	const dismiss = useProviderLoginStore((s) => s.dismissLogin);

	// 卸载清理 = 关闭设置弹窗（ProvidersPanel 随 SettingsDialog 整树卸载）时取消进行中流程：
	// 有活跃流程且非 error 态 → invoke 取消；error 态保留（对话框重开后仍展示错误）。login 状态无条件清空。
	// （LoginDialog 恒挂载于 ProvidersPanel，login 为 null 时渲染 null 不卸载组件，本 effect 只在真卸载时跑）
	useEffect(
		() => () => {
			const s = useProviderLoginStore.getState();
			if (s.login && !s.login.error) s.cancelProviderLogin();
			useProviderLoginStore.setState({ login: null });
		},
		[],
	);

	if (!login) return null;
	const { pendingPrompt, deviceCode, authUrl, infoLinks } = login;
	const prompt = pendingPrompt?.prompt;

	return (
		<EditorialModal
			open
			title={t(login.loginKind === "apiKey" ? "settings.login.apiKeyTitle" : "settings.login.title", {
				name: providerDisplayName(login.providerId, login.providerName, t),
			})}
			tone={login.error ? "err" : "working"}
			showTopAccentBar={Boolean(login.error)}
			size="sm"
			testId="provider-login-dialog"
			closeOnBackdropClick={false}
			onClose={login.error ? dismiss : cancel}
			actions={[
				{
					label: t(login.error ? "common.close" : "common.cancel"),
					variant: login.error ? "primary" : "secondary",
					autoFocus: Boolean(login.error || !prompt),
					onClick: login.error ? dismiss : cancel,
				},
			]}
		>
			<div className="space-y-3">
				{/* 设备码：验证码 + 复制按钮 + 验证链接，SDK 侧自行轮询 */}
				{deviceCode && (
					<div className="rounded-lg border border-border bg-canvas/70 px-3 py-3">
						<p className="text-[11px] text-ink-faint">{t("settings.login.deviceCodeHint")}</p>
						<div className="mt-2 flex items-center justify-center gap-2">
							<p className="select-all font-mono text-lg font-semibold tracking-widest text-ink">
								{deviceCode.userCode}
							</p>
							<CopyButton value={deviceCode.userCode} label={t("settings.v2.providers.copyCode")} />
						</div>
						{isSafeHttpUrl(deviceCode.verificationUri) ? (
							<button
								type="button"
								className="mt-1 block w-full truncate text-center text-xs text-ink-dim underline underline-offset-2 hover:text-ink"
								onClick={() => openSafeExternal(deviceCode.verificationUri)}
							>
								{deviceCode.verificationUri}
							</button>
						) : (
							<p className="mt-1 block w-full truncate text-center text-xs text-ink-dim">
								{deviceCode.verificationUri}
							</p>
						)}
						{deviceCode.expiresInSeconds ? (
							<p className="mt-1 text-center text-[11px] text-ink-faint">
								{t("settings.login.deviceCodeExpires", {
									minutes: Math.ceil(deviceCode.expiresInSeconds / 60),
								})}
							</p>
						) : null}
					</div>
				)}

				{/* 浏览器授权：已自动打开，URL 校验 http(s) 后可点击重开或复制兜底 */}
				{authUrl && (
					<div className="rounded-lg border border-border bg-canvas/70 px-3 py-3">
						<p className="text-xs text-ink-2">{t("settings.login.browserHint")}</p>
						{isSafeHttpUrl(authUrl.url) ? (
							<button
								type="button"
								className="mt-1 block w-full truncate text-left font-mono text-[11px] text-ink-dim underline underline-offset-2 hover:text-ink"
								title={authUrl.url}
								onClick={() => openSafeExternal(authUrl.url)}
							>
								{authUrl.url}
							</button>
						) : (
							<p
								className="mt-1 block w-full truncate text-left font-mono text-[11px] text-ink-dim"
								title={authUrl.url}
							>
								{authUrl.url}
							</p>
						)}
						<div className="mt-2 flex items-center gap-2">
							{isSafeHttpUrl(authUrl.url) && (
								<V2Button
									size="sm"
									variant="secondary"
									type="button"
									onClick={() => openSafeExternal(authUrl.url)}
								>
									{t("settings.v2.providers.openBrowser")}
								</V2Button>
							)}
							<CopyButton value={authUrl.url} label={t("settings.v2.providers.copyUrl")} />
						</div>
						{authUrl.instructions && (
							<p className="mt-1 text-[11px] text-ink-faint">
								{localizeRuntimeMessage(authUrl.instructions, language)}
							</p>
						)}
					</div>
				)}

				{/* 选择提示（如 codex 的浏览器/设备码二选一） */}
				{prompt?.type === "select" && (
					<div>
						<p className="text-[12px] text-ink-2">{localizeRuntimeMessage(prompt.message, language)}</p>
						<div className="mt-2 flex flex-col items-stretch gap-2">
							{prompt.options.map((option) => (
								<V2Button
									key={option.id}
									variant="primary"
									type="button"
									className="justify-start text-left"
									onClick={() => respond(option.id)}
								>
									{localizeRuntimeMessage(option.label, language)}
									{option.description && (
										<span className="ml-1 text-xs opacity-70">
											{localizeRuntimeMessage(option.description, language)}
										</span>
									)}
								</V2Button>
							))}
						</div>
					</div>
				)}

				{/* 输入提示（manual_code / text / secret）；key=promptId 换提示时重挂载重置输入 */}
				{prompt && prompt.type !== "select" && pendingPrompt && (
					<PromptInput key={pendingPrompt.promptId} prompt={prompt} onSubmit={respond} />
				)}

				{/* info 链接（仅允许 http(s) 协议） */}
				{infoLinks?.some((link) => isSafeHttpUrl(link.url)) && (
					<div className="flex flex-wrap gap-2">
						{infoLinks
							.filter((link) => isSafeHttpUrl(link.url))
							.map((link) => (
								<button
									key={link.url}
									type="button"
									className="text-xs text-ink-dim underline underline-offset-2 hover:text-ink"
									onClick={() => openSafeExternal(link.url)}
								>
									{link.label ? localizeRuntimeMessage(link.label, language) : link.url}
								</button>
							))}
					</div>
				)}

				{/* 状态行：等待中 spinner + 最新 progress/info 文案 */}
				{!login.error && (
					<div
						className="flex items-center gap-2 text-[11px] text-ink-faint"
						role="status"
						aria-live="polite"
					>
						<span
							className="h-3 w-3 shrink-0 animate-spin rounded-full border-[1.5px] border-current border-t-transparent"
							aria-hidden="true"
						/>
						<span className="truncate">
							{login.statusLine
								? localizeRuntimeMessage(login.statusLine, language)
								: t(
										login.loginKind === "apiKey"
											? "settings.login.waitingInteractive"
											: "settings.login.waiting",
									)}
						</span>
					</div>
				)}

				{login.error && (
					<p className="rounded-lg bg-err/10 px-3 py-2 text-[12px] break-all text-err" role="alert">
						{t("settings.login.failed")}
						{language === "zh" ? "：" : ": "}
						{localizeRuntimeMessage(login.error, language)}
					</p>
				)}
			</div>
		</EditorialModal>
	);
}

/** 输入提示（manual_code / text / secret）：本地输入态随 promptId 重挂载重置 */
function PromptInput({
	prompt,
	onSubmit,
}: {
	prompt: Exclude<LoginAuthPrompt, { type: "select" }>;
	onSubmit: (value: string) => void;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const inputId = useId();
	const [input, setInput] = useState("");
	const inputRef = useRef<HTMLInputElement>(null);
	useEffect(() => {
		inputRef.current?.focus();
	}, []);
	// secret 不许空提交（key 无空值语义）；text/manual_code 允许空（CLI 语义：回车=空串，
	// 如 Bedrock credential-chain 的 "press Enter to continue"、Vertex 的 project/location）
	const allowEmpty = prompt.type !== "secret";
	const submit = () => {
		if (!allowEmpty && !input.trim()) return;
		onSubmit(input.trim());
	};
	const placeholder = prompt.placeholder
		? localizeRuntimeMessage(prompt.placeholder, language)
		: prompt.type === "manual_code"
			? t("settings.v2.providers.manualCodePlaceholder")
			: undefined;

	return (
		<div className="mt-3">
			<label htmlFor={inputId} className="block text-[12px] text-ink-2">
				{localizeRuntimeMessage(prompt.message, language)}
			</label>
			<div className="mt-2 flex items-center gap-2">
				<input
					id={inputId}
					ref={inputRef}
					type={prompt.type === "secret" ? "password" : "text"}
					className="min-w-0 flex-1 rounded-lg border border-border px-3 py-2 text-[12px] outline-none focus:border-ink-faint"
					placeholder={placeholder}
					autoCorrect="off"
					autoCapitalize="none"
					spellCheck={false}
					value={input}
					onChange={(e) => setInput(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
							e.preventDefault();
							submit();
						}
					}}
				/>
				<V2Button variant="primary" type="button" onClick={submit} disabled={!allowEmpty && !input.trim()}>
					{t("settings.login.submit")}
				</V2Button>
			</div>
		</div>
	);
}
