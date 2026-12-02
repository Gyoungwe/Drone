import type { ComputeHost, ComputeSshConfigHost } from "@drone/shared";
import type { FormEvent } from "react";
import { useT } from "../../i18n";
import { ChevronDownIcon, RefreshIcon } from "../icons";
import { Dropdown } from "../ui/Dropdown";

export interface HostFormState {
	alias: string;
	displayName: string;
	endpoint: string;
	port: string;
	user: string;
	identityFile: string;
	jumpHosts: string;
	hostKeyFingerprint: string;
	workspaceRoot: string;
}

export const EMPTY_HOST_FORM: HostFormState = {
	alias: "",
	displayName: "",
	endpoint: "",
	port: "",
	user: "",
	identityFile: "",
	jumpHosts: "",
	hostKeyFingerprint: "",
	workspaceRoot: "",
};

/** 从本机 ~/.ssh/config 导入主机的下拉菜单（#19：替代原先占满 711px 的展开卡墙）。 */
export function SshConfigDropdown({
	hosts,
	sshConfigHosts,
	loading,
	onDiscover,
	onAdd,
}: {
	hosts: ComputeHost[];
	sshConfigHosts: ComputeSshConfigHost[];
	loading: boolean;
	onDiscover: () => void;
	onAdd: (entry: ComputeSshConfigHost) => void;
}) {
	const t = useT();
	return (
		<Dropdown
			trigger={
				<span className="inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-3 py-1 text-[12px] font-medium text-ink-2 transition-colors hover:border-border-strong hover:bg-hover hover:text-ink">
					<span>{t("panel.compute.sshConfigDropdown")}</span>
					<span className="rounded bg-hover px-1 text-[10px] tabular-nums text-ink-dim">
						{sshConfigHosts.length}
					</span>
					<ChevronDownIcon size={12} />
				</span>
			}
		>
			{(close) => (
				<div className="w-72 p-1" data-testid="ssh-config-dropdown-menu">
					<div className="flex items-center justify-between border-b border-border px-2 pb-2">
						<span className="font-mono text-[11px] text-ink-faint">~/.ssh/config</span>
						<button
							type="button"
							className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-ink-2 hover:bg-hover"
							disabled={loading}
							onClick={onDiscover}
						>
							<RefreshIcon size={11} className={loading ? "animate-spin" : ""} />
							{loading ? t("panel.compute.sshConfigReading") : t("panel.compute.sshConfigRead")}
						</button>
					</div>
					{sshConfigHosts.length === 0 ? (
						<p className="px-2 py-3 text-[11px] text-ink-faint">{t("panel.compute.sshConfigEmpty")}</p>
					) : (
						<ul className="mt-1 max-h-60 space-y-1 overflow-y-auto">
							{sshConfigHosts.map((entry) => {
								const configured = hosts.some((host) => host.alias === entry.alias);
								return (
									<li key={entry.alias}>
										<button
											type="button"
											disabled={configured}
											className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-hover disabled:opacity-50"
											onClick={() => {
												onAdd(entry);
												close();
											}}
										>
											<span className="min-w-0 flex-1">
												<span className="block truncate text-[12px] font-medium text-ink">{entry.alias}</span>
												<span className="block truncate font-mono text-[10px] text-ink-faint">
													{entry.user ? `${entry.user}@` : ""}
													{entry.hostname || entry.alias}
													{entry.port ? `:${entry.port}` : ""}
												</span>
											</span>
											<span className="shrink-0 text-[11px] text-ink-dim">
												{configured
													? t("panel.compute.sshConfigAdded")
													: `+ ${t("panel.compute.sshConfigAdd")}`}
											</span>
										</button>
									</li>
								);
							})}
						</ul>
					)}
				</div>
			)}
		</Dropdown>
	);
}

/** 手动登记远程 SSH 主机的紧凑内联表单。 */
export function ManualHostForm({
	form,
	onChange,
	onSubmit,
	onClose,
}: {
	form: HostFormState;
	onChange: (next: HostFormState) => void;
	onSubmit: (event: FormEvent) => void;
	onClose: () => void;
}) {
	const t = useT();
	const inputCls =
		"min-w-0 rounded-lg border border-border bg-surface px-3 py-2 text-[12px] text-ink outline-none placeholder:text-ink-faint focus:border-border-strong";
	return (
		<form
			className="mt-4 rounded-xl border border-border bg-canvas/60 p-4"
			onSubmit={onSubmit}
			data-testid="manual-host-form"
		>
			<div className="mb-3 flex items-center justify-between gap-2">
				<span className="text-[12px] font-medium text-ink">{t("panel.compute.manualHostTitle")}</span>
				<button type="button" className="text-[11px] text-ink-faint hover:text-ink" onClick={onClose}>
					{t("panel.compute.close")}
				</button>
			</div>
			<div className="grid gap-2 sm:grid-cols-3">
				<input
					className={inputCls}
					value={form.alias}
					onChange={(e) => onChange({ ...form, alias: e.target.value })}
					placeholder={t("panel.compute.alias")}
					aria-label={t("panel.compute.alias")}
				/>
				<input
					className={inputCls}
					value={form.displayName}
					onChange={(e) => onChange({ ...form, displayName: e.target.value })}
					placeholder={t("panel.compute.displayName")}
					aria-label={t("panel.compute.displayName")}
				/>
				<input
					className={inputCls}
					value={form.endpoint}
					onChange={(e) => onChange({ ...form, endpoint: e.target.value })}
					placeholder={t("panel.compute.endpoint")}
					aria-label={t("panel.compute.endpoint")}
				/>
				<input
					className={inputCls}
					value={form.user}
					onChange={(e) => onChange({ ...form, user: e.target.value })}
					placeholder={t("panel.compute.user")}
					aria-label={t("panel.compute.user")}
				/>
				<input
					type="number"
					min={1}
					max={65535}
					className={inputCls}
					value={form.port}
					onChange={(e) => onChange({ ...form, port: e.target.value })}
					placeholder={t("panel.compute.port")}
					aria-label={t("panel.compute.port")}
				/>
				<input
					className={inputCls}
					value={form.workspaceRoot}
					onChange={(e) => onChange({ ...form, workspaceRoot: e.target.value })}
					placeholder={t("panel.compute.workspaceRoot")}
					aria-label={t("panel.compute.workspaceRoot")}
				/>
			</div>
			<div className="mt-3 flex justify-end gap-2">
				<button
					type="submit"
					className="rounded-lg bg-ink px-4 py-2 text-[12px] font-medium text-on-ink hover:opacity-90"
				>
					{t("panel.compute.addHost")}
				</button>
			</div>
		</form>
	);
}
