import type {
	KnowledgeModeBApplyResultView,
	KnowledgeModeBPlanView,
	KnowledgeModeBUndoResultView,
} from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { pushToast } from "../../stores/toasts";
import { saveVaultConfigAndReset } from "./vault-bind-client";

const errMsg = (e: unknown) => stripIpcErrorPrefix(e instanceof Error ? e.message : String(e));

function parseSubDirs(raw: string): string[] | undefined {
	const parts = raw
		.split(/[,\n]/)
		.map((s) => s.trim())
		.filter(Boolean);
	return parts.length > 0 ? parts : undefined;
}

async function execModeBPlan(
	src: string,
	dst: string,
	subDirsRaw: string,
	overrides: Record<string, string> | undefined,
	cwd: string | undefined,
): Promise<KnowledgeModeBPlanView> {
	const subDirs = parseSubDirs(subDirsRaw);
	return (await getPi().knowledgeAct({
		action: "modeBPlan",
		input: {
			sourceVaultRoot: src,
			targetVaultRoot: dst,
			...(subDirs ? { subDirs } : {}),
			...(overrides && Object.keys(overrides).length > 0 ? { slugOverrides: overrides } : {}),
		},
		...(cwd ? { cwd } : {}),
	})) as KnowledgeModeBPlanView;
}

async function execModeBApply(
	plan: KnowledgeModeBPlanView,
	subDirsRaw: string,
	slugDrafts: Record<string, string>,
	cwd: string | undefined,
): Promise<KnowledgeModeBApplyResultView> {
	const subDirs = parseSubDirs(subDirsRaw);
	return (await getPi().knowledgeAct({
		action: "modeBApply",
		input: {
			planId: plan.planId,
			sourceVaultRoot: plan.sourceVaultRoot,
			targetVaultRoot: plan.targetVaultRoot,
			...(subDirs ? { subDirs } : {}),
			slugOverrides: slugDrafts,
		},
		...(cwd ? { cwd } : {}),
	})) as KnowledgeModeBApplyResultView;
}

async function execBindVault(targetVaultRoot: string): Promise<void> {
	await saveVaultConfigAndReset({
		vault: targetVaultRoot,
		enabled: true,
		profile: "hybrid",
		reviewMode: "automatic",
	});
	pushToast("info", "memoryPage.v2.vaultUi.boundToast", targetVaultRoot);
}

async function execUndoBatch(batchId: string, cwd: string | undefined): Promise<void> {
	const res = (await getPi().knowledgeAct({
		action: "modeBUndo",
		input: { batchId },
		...(cwd ? { cwd } : {}),
	})) as KnowledgeModeBUndoResultView;
	pushToast("info", "memoryPage.v2.tidy.undoToast", `${res.batchId.slice(0, 8)} (-${res.removed})`);
}

function useModeBFormState(initialSourceVault: string) {
	const [sourceVaultRoot, setSourceVaultRoot] = useState(initialSourceVault);
	const [targetVaultRoot, setTargetVaultRoot] = useState("");
	const [subDirsRaw, setSubDirsRaw] = useState("");
	const [slugDrafts, setSlugDrafts] = useState<Record<string, string>>({});
	const [slugDirty, setSlugDirty] = useState(false);
	const [confirmed, setConfirmed] = useState(false);

	useEffect(() => {
		if (initialSourceVault && !sourceVaultRoot) setSourceVaultRoot(initialSourceVault);
	}, [initialSourceVault, sourceVaultRoot]);

	const updateSlug = (rawName: string, nextSlug: string) => {
		setSlugDrafts((prev) => ({ ...prev, [rawName]: nextSlug }));
		setSlugDirty(true);
	};

	return {
		sourceVaultRoot,
		setSourceVaultRoot,
		targetVaultRoot,
		setTargetVaultRoot,
		subDirsRaw,
		setSubDirsRaw,
		slugDrafts,
		setSlugDrafts,
		slugDirty,
		setSlugDirty,
		confirmed,
		setConfirmed,
		updateSlug,
	};
}

export function useModeBMigration(
	cwd: string | undefined,
	initialSourceVault: string,
	onMutated: () => void,
) {
	const t = useT();
	const form = useModeBFormState(initialSourceVault);
	const [plan, setPlan] = useState<KnowledgeModeBPlanView | null>(null);
	const [result, setResult] = useState<KnowledgeModeBApplyResultView | null>(null);
	const [undone, setUndone] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const runTask = (fn: () => Promise<void>) => {
		setBusy(true);
		setError(null);
		void fn()
			.catch((e) => setError(errMsg(e)))
			.finally(() => setBusy(false));
	};

	const runPlan = (overrides?: Record<string, string>) =>
		runTask(async () => {
			setResult(null);
			setUndone(false);
			form.setConfirmed(false);
			const res = await execModeBPlan(
				form.sourceVaultRoot.trim(),
				form.targetVaultRoot.trim(),
				form.subDirsRaw,
				overrides,
				cwd,
			);
			setPlan(res);
			form.setSlugDrafts({ ...(res?.projectSlugs ?? {}) });
			form.setSlugDirty(false);
		});

	const runApply = () => {
		if (!plan || !form.confirmed) return;
		runTask(async () => {
			const res = await execModeBApply(plan, form.subDirsRaw, form.slugDrafts, cwd);
			setResult(res);
			setUndone(false);
			pushToast(
				"info",
				"memoryPage.v2.modeB.applyDoneToast",
				t("memoryPage.v2.modeB.applyDoneDetail", { md: res.copiedMarkdown, runs: res.generatedRuns }),
			);
			onMutated();
		});
	};

	const bindNewVault = () => {
		if (!result?.targetVaultRoot) return;
		runTask(async () => {
			await execBindVault(result.targetVaultRoot);
			onMutated();
		});
	};

	const undoBatch = () => {
		if (!result?.batchId) return;
		runTask(async () => {
			await execUndoBatch(result.batchId, cwd);
			setUndone(true);
			onMutated();
		});
	};

	return { ...form, plan, result, undone, busy, error, runPlan, runApply, bindNewVault, undoBatch };
}
