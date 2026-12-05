import type { McpManifestPreview, SkillUrlPreview } from "@drone/shared";
import { useState } from "react";
import { getPi } from "../../api";
import { restartForResearchSkillsWithGuard } from "../../lib/restart-research-skills";
import { pushToast } from "../../stores/toasts";
import { askRestartConfirm } from "../product-confirms";
import { mcpBriefInput, repoBriefInput, skillBriefInput } from "./brief-inputs";
import { useBriefStore } from "./brief-store";
import { resolveSkillRepoSource, resolveSkillUrlCandidates } from "./skill-source-shorthand";

/** 从 URL 添加的三种去向：单个 SKILL.md、Git 技能源、MCP 清单。 */
export type UrlKind = "skill" | "skillRepo" | "mcp";

export type UrlPreview = { kind: "skill"; data: SkillUrlPreview } | { kind: "mcp"; data: McpManifestPreview };

export interface UrlDraft {
	kind: UrlKind;
	url: string;
	license: string;
}

const message = (error: unknown) => String((error as Error)?.message ?? error);

async function install(draft: UrlDraft, preview: UrlPreview | null): Promise<void> {
	const pi = getPi();
	const source = draft.url.trim();
	const license = draft.license.trim();
	if (draft.kind === "mcp") {
		if (preview?.kind !== "mcp") return;
		await pi.addMcpFromManifest(source, preview.data.sha256);
		useBriefStore.getState().enqueue([mcpBriefInput(preview.data.server)]);
		pushToast("info", "skillsConnections.v2.url.addedMcp", preview.data.server.name);
		return;
	}
	if (draft.kind === "skill") {
		if (preview?.kind !== "skill") return;
		const repo = await pi.addSkillRepository({
			kind: "url",
			source: preview.data.finalUrl || preview.data.url,
			license,
			sha256: preview.data.sha256,
		});
		useBriefStore.getState().enqueue([skillBriefInput(preview.data), repoBriefInput(repo)]);
		pushToast("info", "skillsConnections.v2.url.addedSkill", preview.data.name);
	} else {
		const resolved = resolveSkillRepoSource(source);
		const repo = await pi.addSkillRepository({
			kind: "git",
			source: resolved.source,
			...(resolved.ref ? { ref: resolved.ref } : {}),
			...(resolved.subpath ? { subpath: resolved.subpath } : {}),
			license,
		});
		useBriefStore.getState().enqueue([repoBriefInput(repo)]);
		pushToast("info", "skillsConnections.v2.url.addedRepo", repo.name);
	}
	await restartForResearchSkillsWithGuard(askRestartConfirm);
}

/**
 * 从 URL 添加的流程：先只读预览（技能 → previewSkillUrl，MCP → previewMcpManifest），用户核对后
 * 带预览时的 SHA-256 安装；Git 技能源没有预览，直接按许可协议添加。技能需要许可协议。
 */
export function useUrlInstall(onDone: (kind: UrlKind) => void) {
	const [draft, setDraft] = useState<UrlDraft>({ kind: "skill", url: "", license: "" });
	const [preview, setPreview] = useState<UrlPreview | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const edit = (patch: Partial<UrlDraft>) => {
		setDraft((prev) => ({ ...prev, ...patch }));
		if (patch.kind || patch.url !== undefined) setPreview(null);
		setError(null);
	};

	const work = async (step: () => Promise<void>) => {
		setBusy(true);
		setError(null);
		try {
			await step();
		} catch (reason) {
			setError(message(reason));
		} finally {
			setBusy(false);
		}
	};

	const read = () =>
		work(async () => {
			const url = draft.url.trim();
			if (draft.kind === "mcp") {
				setPreview({ kind: "mcp", data: await getPi().previewMcpManifest(url) });
				return;
			}
			const candidates = resolveSkillUrlCandidates(url);
			let lastError: unknown;
			for (const candidate of candidates) {
				try {
					setPreview({ kind: "skill", data: await getPi().previewSkillUrl(candidate) });
					return;
				} catch (err) {
					lastError = err;
				}
			}
			throw lastError ?? new Error("Missing URL");
		});

	const confirm = () =>
		work(async () => {
			await install(draft, preview);
			onDone(draft.kind);
		});

	const needsLicense = draft.kind !== "mcp" && !draft.license.trim();
	const conflict = preview?.kind === "mcp" && preview.data.conflict;
	const ready = draft.kind === "skillRepo" || preview !== null;
	return { draft, edit, preview, busy, error, read, confirm, needsLicense, conflict, ready };
}
