import type {
	DecisionModelConnectionResult,
	DecisionModelEngine,
	DecisionModelSettings,
	DecisionPointKey,
} from "@drone/shared";
import {
	type Dispatch,
	type MutableRefObject,
	type SetStateAction,
	useEffect,
	useRef,
	useState,
} from "react";
import { getPi } from "../../api";
import type { useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { askConfirm } from "../confirm-store";
import { DEFAULT_DECISION_SETTINGS, JEV_LATEST_ALIAS } from "./decision-model-form";

type T = ReturnType<typeof useT>;
const DM = "settings.v2.modelPicker.decisionModel" as const;

const failToast = (error: unknown) =>
	pushToast("error", "contextMenu.failed", error instanceof Error ? error.message : String(error));

function applyProbeResult(
	prev: DecisionModelSettings,
	result: DecisionModelConnectionResult,
): DecisionModelSettings {
	if (!prev.apiKeySet) return prev;
	const nextAvailable = result.availableModels?.length ? result.availableModels : prev.availableModels;
	const nextResolved =
		result.availableModels?.[0] ?? (!prev.selectedModel && result.model ? result.model : prev.resolvedModel);
	if (nextResolved === prev.resolvedModel && nextAvailable === prev.availableModels) return prev;
	return {
		...prev,
		...(nextResolved ? { resolvedModel: nextResolved } : {}),
		...(nextAvailable ? { availableModels: nextAvailable } : {}),
	};
}

function useDecisionModelBootstrap(
	seqRef: MutableRefObject<number>,
	mountedRef: MutableRefObject<boolean>,
	setSettings: Dispatch<SetStateAction<DecisionModelSettings>>,
) {
	useEffect(() => {
		mountedRef.current = true;
		const seq = ++seqRef.current;
		let unsub: (() => void) | undefined;
		void Promise.resolve()
			.then(() => {
				const pi = getPi();
				unsub = pi.onLocalLayaProgress?.((localLaya) => {
					if (mountedRef.current) setSettings((prev) => ({ ...prev, localLaya }));
				});
				return pi.getDecisionModelSettings();
			})
			.then((s) => {
				if (mountedRef.current && seq === seqRef.current) setSettings(s);
			})
			.catch((error) => {
				if (mountedRef.current && seq === seqRef.current) failToast(error);
			});
		return () => {
			mountedRef.current = false;
			unsub?.();
		};
	}, [mountedRef, seqRef, setSettings]);
}

async function probeDecisionConnection(opts: {
	seq: number;
	isCurrent: (seq: number) => boolean;
	engineRef: MutableRefObject<DecisionModelEngine | undefined>;
	setTesting: Dispatch<SetStateAction<boolean>>;
	setTestResult: Dispatch<SetStateAction<DecisionModelConnectionResult | null>>;
	setSettings: Dispatch<SetStateAction<DecisionModelSettings>>;
}) {
	opts.setTesting(true);
	opts.setTestResult(null);
	try {
		const result = await getPi().testDecisionModelConnection();
		if (!opts.isCurrent(opts.seq)) return;
		opts.setTestResult(result);
		if (result.ok) {
			opts.setSettings((prev) => applyProbeResult(prev, result));
			if (opts.engineRef.current === "laya-local") {
				const latest = await getPi()
					.getDecisionModelSettings()
					.catch(() => null);
				if (latest?.localLaya && opts.isCurrent(opts.seq)) {
					opts.setSettings((prev) => ({ ...prev, localLaya: latest.localLaya }));
				}
			}
		}
	} catch (error) {
		if (opts.isCurrent(opts.seq)) failToast(error);
	} finally {
		if (opts.isCurrent(opts.seq)) opts.setTesting(false);
	}
}

export function useDecisionModelState() {
	const [settings, setSettings] = useState<DecisionModelSettings>(DEFAULT_DECISION_SETTINGS);
	const [apiKeyInput, setApiKeyInput] = useState("");
	const [busy, setBusy] = useState(false);
	const [localInstalling, setLocalInstalling] = useState(false);
	const [testing, setTesting] = useState(false);
	const [testResult, setTestResult] = useState<DecisionModelConnectionResult | null>(null);
	const seqRef = useRef(0);
	const mountedRef = useRef(true);
	const engineRef = useRef<DecisionModelEngine | undefined>(undefined);
	engineRef.current = settings.engine;
	const isCurrent = (seq: number) => mountedRef.current && seq === seqRef.current;

	useDecisionModelBootstrap(seqRef, mountedRef, setSettings);

	const runTest = () =>
		probeDecisionConnection({
			seq: ++seqRef.current,
			isCurrent,
			engineRef,
			setTesting,
			setTestResult,
			setSettings,
		});

	const runBusy = (task: () => Promise<void>) => {
		if (busy) return;
		seqRef.current += 1;
		setBusy(true);
		setTesting(false);
		setTestResult(null);
		void task()
			.catch((error) => {
				if (mountedRef.current) failToast(error);
			})
			.finally(() => {
				if (mountedRef.current) setBusy(false);
			});
	};

	const runInstall = (task: () => Promise<void>) => {
		if (localInstalling) return;
		setLocalInstalling(true);
		setTesting(false);
		setTestResult(null);
		void task()
			.catch((error) => {
				if (mountedRef.current) failToast(error);
			})
			.finally(() => {
				if (mountedRef.current) setLocalInstalling(false);
			});
	};

	const installing = localInstalling || settings.localLaya?.state === "installing";

	return {
		settings,
		setSettings,
		apiKeyInput,
		setApiKeyInput,
		busy,
		installing,
		testing,
		testResult,
		runTest,
		runBusy,
		runInstall,
	};
}

export type DecisionModelState = ReturnType<typeof useDecisionModelState>;

export function useDecisionModelHandlers(s: DecisionModelState, t: T, hideKey: () => void) {
	const save = (
		patch: Partial<Parameters<ReturnType<typeof getPi>["saveDecisionModelSettings"]>[0]>,
		toastKey: Parameters<typeof pushToast>[1],
		arg?: string,
	) =>
		s.runBusy(async () => {
			s.setSettings(await getPi().saveDecisionModelSettings({ enabled: s.settings.enabled, ...patch }));
			pushToast("info", toastKey, arg);
		});
	const onToggle = (v: "on" | "off") => {
		const enabled = v === "on";
		if (enabled !== s.settings.enabled) save({ enabled }, `${DM}.savedToast`);
	};
	const onTogglePoint = (key: DecisionPointKey) =>
		save({ points: { ...s.settings.points, [key]: !s.settings.points[key] } }, `${DM}.savedToast`);
	const onSaveKey = () => {
		const key = s.apiKeyInput.trim();
		if (!key) return;
		s.runBusy(async () => {
			s.setSettings(await getPi().setDecisionModelApiKey(key));
			s.setApiKeyInput("");
			hideKey();
			pushToast("info", `${DM}.keySavedToast`);
			await s.runTest();
		});
	};
	const onClearKey = () => {
		if (s.busy || s.testing) return;
		void askConfirm({
			title: t(`${DM}.clearKeyTitle`),
			body: t(`${DM}.clearKeyBody`),
			confirmLabel: t(`${DM}.clearKey`),
			danger: true,
		}).then(
			(ok) =>
				ok &&
				s.runBusy(async () => {
					s.setSettings(await getPi().clearDecisionModelApiKey());
					hideKey();
					pushToast("info", `${DM}.keyClearedToast`);
				}),
		);
	};
	const onSelectModel = (selectedModel: string) => {
		if (selectedModel !== (s.settings.selectedModel ?? JEV_LATEST_ALIAS)) {
			save({ selectedModel }, `${DM}.modelSwitchedToast`, selectedModel);
		}
	};
	const onToggleCorpusCapture = (corpusCaptureEnabled: boolean) => {
		if (corpusCaptureEnabled !== s.settings.corpusCaptureEnabled) {
			save({ corpusCaptureEnabled }, `${DM}.corpusCaptureSavedToast`);
		}
	};
	const onSelectEngine = (engine: DecisionModelEngine) => {
		if (s.installing) return;
		if (engine !== (s.settings.engine ?? "typesafe-cloud")) save({ engine }, `${DM}.engineSwitchedToast`);
	};
	const onTest = () => {
		if (!s.busy && !s.testing && !s.installing) void s.runTest();
	};
	return {
		onToggle,
		onTogglePoint,
		onToggleCorpusCapture,
		onSaveKey,
		onClearKey,
		onSelectModel,
		onSelectEngine,
		onTest,
	};
}
