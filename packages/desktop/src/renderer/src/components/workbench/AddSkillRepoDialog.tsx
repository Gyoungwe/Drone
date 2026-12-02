import type { SkillRepositoryAddInput } from "@drone/shared";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { Button } from "../ui/Button";
import { EditorialModal } from "../ui/EditorialModal";
import { PromptKbd } from "../ui/PromptCard";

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

/** 添加自定义技能仓库弹窗（统一走 EditorialModal 弹窗模板） */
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
		<EditorialModal
			open
			title={t("skillsConnections.addRepository")}
			size="md"
			testId="add-skill-repo-dialog"
			onClose={onClose}
			footer={
				<>
					<Button size="sm" variant="secondary" onClick={onClose}>
						{t("common.cancel")}
						<PromptKbd>Esc</PromptKbd>
					</Button>
					<Button size="sm" variant="primary" disabled={busy} onClick={onSubmit}>
						{busy ? t("skillsConnections.repositoryWorking") : t("skillsConnections.repositoryAdd")}
					</Button>
				</>
			}
		>
			<div className="space-y-3">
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
							<Button
								size="sm"
								variant="secondary"
								onClick={async () => {
									const path = await getPi().pickPath("directory");
									if (path) onChange({ ...draft, source: path });
								}}
							>
								{t("skillsConnections.browse")}
							</Button>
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
		</EditorialModal>
	);
}
