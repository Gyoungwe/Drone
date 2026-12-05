import type { ComputeHost, ComputeSshConfigHost } from "@drone/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import { useComputeStore } from "../../stores/compute";
import { pushToast } from "../../stores/toasts";
import { askConfirm } from "../confirm-store";
import { type HostForm, hostInputFromForm, hostInputFromSshConfig, LOCAL_HOST_ID } from "./host-model";
import type { LocalEnv } from "./use-local-env";

const errText = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

/**
 * 主机页动作：检测连通（本机重新探测 / 远程 probeHost）、测试并添加（saveHost → 立即检测）、移除（确认弹窗）。
 * 结果一律走提示条模板，标题是固定文案，主机名与延迟放在说明里。
 */
export function useHostActions(local: LocalEnv, select: (id: string) => void) {
	const t = useT();
	const [probingId, setProbingId] = useState<string | null>(null);
	const [adding, setAdding] = useState<"closed" | "open" | "busy">("closed");
	const [adoptingAlias, setAdoptingAlias] = useState<string | null>(null);

	const probeRemote = async (host: ComputeHost) => {
		setProbingId(host.id);
		try {
			const probed = await useComputeStore.getState().probeHost(host.id);
			const ok = probed.health.status === "healthy" || probed.health.status === "degraded";
			const latency = probed.health.latencyMs;
			pushToast(
				ok ? "info" : "warning",
				ok ? "panel.compute.v2.probeOk" : "panel.compute.v2.probeFailed",
				ok && latency != null ? `${probed.displayName} · ${Math.round(latency)}ms` : probed.displayName,
			);
		} catch (reason) {
			pushToast("warning", "panel.compute.v2.probeFailed", `${host.displayName} · ${errText(reason)}`);
		} finally {
			setProbingId(null);
		}
	};

	const probeLocal = async () => {
		setProbingId(LOCAL_HOST_ID);
		const ok = await local.refresh();
		setProbingId(null);
		if (ok) pushToast("info", "panel.compute.v2.localOk");
		else pushToast("warning", "panel.compute.v2.probeFailed", t("panel.compute.v2.thisMachine"));
	};

	const add = async (form: HostForm) => {
		const input = hostInputFromForm(form);
		if (!input) return;
		setAdding("busy");
		try {
			const saved = await useComputeStore.getState().saveHost(input);
			setAdding("closed");
			select(saved.id);
			pushToast("info", "panel.compute.v2.added", saved.displayName);
			await probeRemote(saved);
		} catch (reason) {
			setAdding("open");
			pushToast("error", "panel.compute.v2.addFailed", errText(reason));
		}
	};

	const remove = async (host: ComputeHost) => {
		const ok = await askConfirm({
			title: t("panel.compute.v2.removeTitle", { name: host.displayName }),
			body: t("panel.compute.v2.removeBody"),
			confirmLabel: t("panel.compute.v2.remove"),
			danger: true,
		});
		if (!ok) return;
		await useComputeStore.getState().removeHost(host.id);
		select(LOCAL_HOST_ID);
		pushToast("info", "panel.compute.v2.removed", host.displayName);
	};

	const adoptSshHost = async (entry: ComputeSshConfigHost) => {
		setAdoptingAlias(entry.alias);
		try {
			const saved = await useComputeStore.getState().saveHost(hostInputFromSshConfig(entry));
			select(saved.id);
			pushToast("info", "panel.compute.v2.added", saved.displayName);
			await probeRemote(saved);
		} catch (reason) {
			pushToast("error", "panel.compute.v2.addFailed", errText(reason));
		} finally {
			setAdoptingAlias(null);
		}
	};

	return { probingId, probeRemote, probeLocal, adding, setAdding, add, remove, adoptingAlias, adoptSshHost };
}
