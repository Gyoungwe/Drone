import type { ProviderTestResult } from "@drone/shared";
import { create } from "zustand";
import { useSettingsStore } from "../../stores/settings";

/**
 * 连通检测的「进行态 → 完成态」：结果沿用设置 store 的 testResults（ok / error / 实际回复的模型），
 * 这里只补界面实测的往返耗时（ms），供完成态文案「连通正常 · X 已回复 · 132 ms」。
 */
interface ProviderChecksStore {
	latency: Record<string, number>;
}

export const useProviderChecks = create<ProviderChecksStore>(() => ({ latency: {} }));

export async function checkProvider(
	providerId: string,
	now: () => number = () => performance.now(),
): Promise<void> {
	const start = now();
	await useSettingsStore.getState().test(providerId);
	const ms = Math.round(now() - start);
	useProviderChecks.setState((s) => ({ latency: { ...s.latency, [providerId]: ms } }));
}

export type CheckPhase = "idle" | "testing" | "ok" | "fail";

export function checkPhase(result: ProviderTestResult | "testing" | undefined): CheckPhase {
	if (result === "testing") return "testing";
	if (!result) return "idle";
	return result.ok ? "ok" : "fail";
}
