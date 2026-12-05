import type { ComputeHost, HostToolVersion, ProviderInfo, ProviderTestResult } from "@drone/shared";
import { create } from "zustand";

export const ONBOARDING_DONE_KEY = "drone.v2.onboarding.done";
export const ONBOARDING_VERSION = "1";

export type OnboardingStep = 1 | 2 | 3;
export type WorkspaceMode = "project" | "daily";
export type KnowledgeMode = "enable" | "disable";
export type ProviderProbeState = ProviderTestResult | "testing";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PREFERRED_TOOL_IDS = ["python", "r", "git", "conda", "docker"] as const;

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

export interface ProviderSummary {
	configured: ProviderInfo[];
	unconfigured: ProviderInfo[];
}

export function isAuthExpiryError(error?: string): boolean {
	if (!error) return false;
	return /\b401\b|unauthoriz|expired|invalid_grant|token/i.test(error);
}

export function isValidContactEmail(raw: string): boolean {
	const trimmed = raw.trim();
	return (
		trimmed.length > 0 && trimmed.length <= 254 && !hasControlChar(trimmed) && EMAIL_PATTERN.test(trimmed)
	);
}

export function summarizeProviders(providers: readonly ProviderInfo[]): ProviderSummary {
	const configured: ProviderInfo[] = [];
	const unconfigured: ProviderInfo[] = [];
	for (const provider of providers) {
		if (provider.configured) configured.push(provider);
		else unconfigured.push(provider);
	}
	return { configured, unconfigured };
}

/** 未配置 DeepSeek 时，挑选首个已配置且含可用模型的提供方作为默认 searchModel 兜底。 */
export function pickFallbackSearchModel(providers: readonly ProviderInfo[]): string | null {
	if (providers.some((p) => p.id === "deepseek" && p.configured)) return null;
	const first = providers.find((p) => p.configured && p.models.length > 0);
	const model = first?.models[0];
	return first && model ? `${first.id}/${model.id}` : null;
}

export function pickKeyEnvTools(tools: readonly HostToolVersion[]): HostToolVersion[] {
	const picked: HostToolVersion[] = [];
	const seen = new Set<string>();
	for (const target of PREFERRED_TOOL_IDS) {
		const found = tools.find((t) => {
			const id = t.id.toLowerCase();
			const label = t.label.toLowerCase();
			return id === target || id.startsWith(`${target}3`) || label === target;
		});
		if (found && !seen.has(found.id)) {
			seen.add(found.id);
			picked.push(found);
		}
	}
	return picked.length > 0 ? picked : tools.slice(0, 5);
}

export function countRemoteSshHosts(hosts: readonly ComputeHost[], sshConfigCount: number): number {
	const registered = hosts.filter((h) => h.kind === "ssh" || h.id !== "local").length;
	return Math.max(registered, sshConfigCount);
}

export function formatRamGb(bytes: number): string {
	const gb = bytes / 1024 ** 3;
	return gb >= 10 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`;
}

export function isOnboardingDone(): boolean {
	try {
		return (
			typeof localStorage !== "undefined" && localStorage.getItem(ONBOARDING_DONE_KEY) === ONBOARDING_VERSION
		);
	} catch {
		return false;
	}
}

export function markOnboardingDone(): void {
	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(ONBOARDING_DONE_KEY, ONBOARDING_VERSION);
		}
	} catch {
		// 存储不可用时仅在本次会话关闭引导
	}
}

export function hasOnboardingHostApi(): boolean {
	if (typeof window === "undefined") return false;
	const pi = (window as { pi?: Partial<Window["pi"]> }).pi;
	return Boolean(
		pi &&
			typeof pi.listProviders === "function" &&
			typeof pi.getKnowledgeVaultConfig === "function" &&
			typeof pi.saveKnowledgeVaultConfig === "function",
	);
}

export function shouldAutoOpenOnboarding(): boolean {
	return hasOnboardingHostApi() && !isOnboardingDone();
}

interface OnboardingStore {
	open: boolean;
	openModal: () => void;
	closeModal: () => void;
	completeOnboarding: () => void;
}

export const useOnboardingStore = create<OnboardingStore>((set) => ({
	open: false,
	openModal: () => set({ open: true }),
	closeModal: () => set({ open: false }),
	completeOnboarding: () => {
		markOnboardingDone();
		set({ open: false });
	},
}));
