import type { SigningStatus } from "@drone/shared";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { Button } from "../ui/Button";

/**
 * 重置签名密钥前的确认：写明之前的记录都会变成无法核对、不能撤销。回车在框里一律拦下，焦点先在「取消」，
 * 只有点「重置」才重置；Esc 取消（沿用清空记忆的确认框做法）。
 */
function ResetConfirm({
	busy,
	onConfirm,
	onCancel,
}: {
	busy: boolean;
	onConfirm: () => void;
	onCancel: () => void;
}) {
	const t = useT();
	const cancelRef = useRef<HTMLButtonElement>(null);
	useEffect(() => cancelRef.current?.focus(), []);
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === "Enter") {
			event.preventDefault();
			event.stopPropagation();
		} else if (event.key === "Escape") onCancel();
	};
	return (
		<div
			role="alertdialog"
			aria-modal="false"
			aria-label={t("bots.signing.confirmTitle")}
			className="mt-2 rounded-lg border border-err/40 bg-err/5 p-3"
			onKeyDown={onKeyDown}
		>
			<p className="text-[13px] font-medium text-ink">{t("bots.signing.confirmTitle")}</p>
			<p className="mt-1 text-ink-2">{t("bots.signing.confirmBody")}</p>
			<p className="mt-1 font-medium text-err">{t("bots.signing.confirmIrreversible")}</p>
			<p className="mt-1 text-[11px] text-ink-faint">{t("bots.signing.noEnter")}</p>
			<div className="mt-2 flex justify-end gap-2">
				<button
					ref={cancelRef}
					type="button"
					className="rounded-lg px-3 py-2 text-ink-dim hover:bg-hover"
					onClick={onCancel}
				>
					{t("bots.signing.cancel")}
				</button>
				<button
					type="button"
					className="rounded-full bg-err px-3 py-2 font-medium text-white disabled:opacity-40"
					disabled={busy}
					onClick={onConfirm}
				>
					{t("bots.signing.confirm")}
				</button>
			</div>
		</div>
	);
}

/**
 * 钥匙串不可用、或核对记录用的密钥打不开时的说明（Bot 页与设置页共用）。密钥打不开时给「重置签名密钥」，
 * 二次确认后才调用宿主方法；重置后通知调用方刷新（两个 bot 恢复可用）。
 */
export function SigningNotice({ onReset }: { onReset?: () => void }) {
	const t = useT();
	const [status, setStatus] = useState<SigningStatus | null>(null);
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
	useEffect(() => {
		let live = true;
		void getPi()
			.getSigningStatus()
			.then((next) => live && setStatus(next))
			.catch(() => undefined);
		return () => {
			live = false;
		};
	}, []);
	const reset = () => {
		setBusy(true);
		getPi()
			.resetSigningKey({ confirm: true })
			.then((next) => {
				setStatus(next);
				setConfirming(false);
				const ok = next.state === "ok";
				setMessage({
					ok,
					text: ok ? t("bots.signing.done") : t("bots.signing.failed", { detail: next.state }),
				});
				onReset?.();
			})
			.catch((failure: unknown) =>
				setMessage({ ok: false, text: t("bots.signing.failed", { detail: String(failure) }) }),
			)
			.finally(() => setBusy(false));
	};
	if (message?.ok)
		return (
			<p className="mb-3 text-[12px] text-ok" role="status">
				{message.text}
			</p>
		);
	// unknown：本次运行还没用到签名，宿主没碰钥匙串，没有可报的问题。
	if (!status || status.state === "ok" || status.state === "unknown") return null;
	const keychain = status.state === "keychain-unavailable";
	return (
		<section
			className="mb-3 rounded-xl border border-warn/50 bg-warn/5 p-3 text-[12px]"
			data-testid="signing-notice"
			aria-label={t(keychain ? "bots.signing.keychainTitle" : "bots.signing.keyTitle")}
		>
			<p className="text-[13px] font-semibold text-warn">
				{t(keychain ? "bots.signing.keychainTitle" : "bots.signing.keyTitle")}
			</p>
			<p className="mt-1 text-ink-2">{t(keychain ? "bots.signing.keychainBody" : "bots.signing.keyBody")}</p>
			{!keychain && !confirming && (
				<Button
					size="sm"
					variant="secondary"
					tone="danger"
					className="mt-2"
					onClick={() => setConfirming(true)}
				>
					{t("bots.signing.reset")}
				</Button>
			)}
			{confirming && <ResetConfirm busy={busy} onConfirm={reset} onCancel={() => setConfirming(false)} />}
			{message && !message.ok && (
				<p className="mt-1 text-err" role="alert">
					{message.text}
				</p>
			)}
		</section>
	);
}
