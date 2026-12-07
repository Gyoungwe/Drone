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
	cwd: string | undefined,
): Promise<KnowledgeModeBApplyResultView> {
	return (await getPi().knowledgeAct({
		action: "modeBApply",
		input: {
			planId: plan.planId,
			sourceVaultRoot: plan.sourceVaultRoot,
			targetVaultRoot: plan.targetVaultRoot,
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

async function execUndoBatch(
	batchId: string,
	targetVaultRoot: string,
	cwd: string | undefined,
): Promise<void> {
	const res = (await getPi().knowledgeAct({
		action: "modeBUndo",
		input: { batchId, targetVaultRoot },
		...(cwd ? { cwd } : {}),
	})) as KnowledgeModeBUndoResultView;
	pushToast("info", "memoryPage.v2.tidy.undoToast", `${res.batchId.slice(0, 8)} (-${res.removed})`);
}

function useModeBFormState(initialSourceVault: string) {
	const [sourceVaultRoot, setSourceVaultRootRaw] = useState(initialSourceVault);
	const [targetVaultRoot, setTargetVaultRootRaw] = useState("");
	const [subDirsRaw, setSubDirsRawValue] = useState("");
	const [plannedKey, setPlannedKey] = useState<string | null>(null);
	const [slugDrafts, setSlugDrafts] = useState<Record<string, string>>({});
	const [slugDirty, setSlugDirty] = useState(false);
	const [confirmed, setConfirmed] = useState(false);

	useEffect(() => {
		if (initialSourceVault && !sourceVaultRoot) setSourceVaultRootRaw(initialSourceVault);
	}, [initialSourceVault, sourceVaultRoot]);

	const currentKey = `${sourceVaultRoot.trim()}\0${targetVaultRoot.trim()}\0${subDirsRaw.trim()}`;
	const planStale = plannedKey !== null && plannedKey !== currentKey;

	const setSourceVaultRoot = (v: string) => {
		setSourceVaultRootRaw(v);
		setConfirmed(false);
	};
	const setTargetVaultRoot = (v: string) => {
		setTargetVaultRootRaw(v);
		setConfirmed(false);
	};
	const setSubDirsRaw = (v: string) => {
		setSubDirsRawValue(v);
		setConfirmed(false);
	};
	const updateSlug = (rawName: string, nextSlug: string) => {
		setSlugDrafts((prev) => ({ ...prev, [rawName]: nextSlug }));
		setSlugDirty(true);
		setConfirmed(false);
	};

	return {
		sourceVaultRoot,
		setSourceVaultRoot,
		targetVaultRoot,
		setTargetVaultRoot,
		subDirsRaw,
		setSubDirsRaw,
		currentKey,
		planStale,
		setPlannedKey,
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
			const key = form.currentKey;
			const res = await execModeBPlan(
				form.sourceVaultRoot.trim(),
				form.targetVaultRoot.trim(),
				form.subDirsRaw,
				overrides,
				cwd,
			);
			setPlan(res);
			form.setPlannedKey(key);
			form.setSlugDrafts({ ...(res?.projectSlugs ?? {}) });
			form.setSlugDirty(false);
		});

	const runApply = () => {
		if (!plan || !form.confirmed || form.slugDirty || form.planStale) return;
		runTask(async () => {
			const res = await execModeBApply(plan, cwd);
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
			await execUndoBatch(result.batchId, result.targetVaultRoot, cwd);
			setUndone(true);
			onMutated();
		});
	};

	return { ...form, plan, result, undone, busy, error, runPlan, runApply, bindNewVault, undoBatch };
}
