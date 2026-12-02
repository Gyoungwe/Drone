import type { SkillRepositoryAddInput } from "@drone/shared";
import { getPi } from "../../api";
import { useT } from "../../i18n";

function RepoKindToggle({
	kind,
	onSelect,
}: {
	kind: SkillRepositoryAddInput["kind"];
	onSelect: (kind: SkillRepositoryAddInput["kind"]) => void;
}) {
	const t = useT();
	return (
		<div className="flex gap-2">
			{(["git", "local"] as const).map((item) => (
				<button
					key={item}
					type="button"
					className={`rounded-lg border px-3 py-2 text-xs ${kind === item ? "border-ink bg-ink text-on-ink" : "border-border text-ink-2 hover:bg-hover"}`}
					onClick={() => onSelect(item)}
				>
					{item === "git" ? "Git URL" : t("skillsConnections.localSource")}
				</button>
			))}
		</div>
	);
}

/** 添加自定义技能仓库弹窗（从 SkillsSection 拆出，保持模块精简） */
export function AddSkillRepoDialog({
	draft,
	busy,
	onChange,
	onClose,
	onSubmit,
}: {
	draft: SkillRepositoryAddInput;
	busy: boolean;
	onChange: (next: SkillRepositoryAddInput) => void;
	onClose: () => void;
	onSubmit: () => void;
}) {
	const t = useT();
	return (
		<div className="fixed inset-0 z-40 flex items-center justify-center bg-black/30 p-4" role="presentation">
			<div
				className="w-full max-w-lg rounded-2xl border border-border bg-surface p-5 shadow-2xl"
				role="dialog"
				aria-modal="true"
				aria-labelledby="skill-repository-dialog-title"
			>
				<div className="flex items-center justify-between gap-3">
					<h2 id="skill-repository-dialog-title" className="text-sm font-semibold text-ink">
						{t("skillsConnections.addRepository")}
					</h2>
					<button
						type="button"
						className="rounded-lg px-2 py-1 text-ink-faint hover:bg-hover"
						onClick={onClose}
						aria-label={t("common.close")}
					>
						✕
					</button>
				</div>
				<div className="mt-4 space-y-3">
					<RepoKindToggle kind={draft.kind} onSelect={(kind) => onChange({ ...draft, kind })} />
					<label className="block text-xs text-ink-dim">
						<span>{draft.kind === "git" ? "Git URL" : t("skillsConnections.localDirectory")}</span>
						<div className="mt-1 flex gap-2">
							<input
								className="min-w-0 flex-1 rounded-lg border border-border bg-canvas px-3 py-2 text-xs text-ink outline-none focus:border-ink"
								value={draft.source}
								onChange={(event) => onChange({ ...draft, source: event.target.value })}
								placeholder={draft.kind === "git" ? "https://github.com/org/repo.git" : "/path/to/skills"}
							/>
							{draft.kind === "local" && (
								<button
									type="button"
									className="rounded-lg border border-border px-3 py-2 text-xs text-ink-2 hover:bg-hover"
									onClick={async () => {
										const path = await getPi().pickPath("directory");
										if (path) onChange({ ...draft, source: path });
									}}
								>
									{t("skillsConnections.browse")}
								</button>
							)}
						</div>
					</label>
					<label className="block text-xs text-ink-dim">
						<span>{t("skillsConnections.repositoryLicense")}</span>
						<input
							className="mt-1 w-full rounded-lg border border-border bg-canvas px-3 py-2 text-xs text-ink outline-none focus:border-ink"
							value={draft.license}
							onChange={(event) => onChange({ ...draft, license: event.target.value })}
							placeholder="MIT / Apache-2.0 / permission granted"
						/>
					</label>
				</div>
				<div className="mt-5 flex justify-end gap-2">
					<button
						type="button"
						className="rounded-lg border border-border px-3 py-2 text-xs text-ink-2 hover:bg-hover"
						onClick={onClose}
					>
						{t("common.cancel")}
					</button>
					<button
						type="button"
						className="rounded-lg bg-ink px-4 py-2 text-xs text-on-ink hover:opacity-90 disabled:opacity-50"
						disabled={busy}
						onClick={onSubmit}
					>
						{busy ? t("skillsConnections.repositoryWorking") : t("skillsConnections.repositoryAdd")}
					</button>
				</div>
			</div>
		</div>
	);
}
