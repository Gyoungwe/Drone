import type { ComputeHost, ComputeSshConfigHost } from "@drone/shared";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";
import { useComputeStore } from "../../stores/compute";
import { EMPTY_HOST_FORM, type HostFormState } from "./RemoteHostAddControls";

function useSshDiscovery() {
	const [sshConfigHosts, setSshConfigHosts] = useState<ComputeSshConfigHost[]>([]);
	const [sshConfigLoading, setSshConfigLoading] = useState(false);

	const discoverSshHosts = useCallback(async () => {
		setSshConfigLoading(true);
		try {
			const discovered = await getPi().listSshConfig();
			setSshConfigHosts(Array.isArray(discovered) ? discovered : []);
		} catch (reason) {
			useComputeStore.setState({ error: reason instanceof Error ? reason.message : String(reason) });
		} finally {
			setSshConfigLoading(false);
		}
	}, []);

	useEffect(() => {
		void discoverSshHosts();
	}, [discoverSshHosts]);

	return { sshConfigHosts, sshConfigLoading, discoverSshHosts };
}

async function saveManualHost(form: HostFormState): Promise<boolean> {
	if (!form.alias || !form.displayName) return false;
	const port = Number(form.port);
	await useComputeStore.getState().saveHost({
		alias: form.alias,
		displayName: form.displayName,
		kind: "ssh",
		...(form.endpoint ? { endpoint: form.endpoint } : {}),
		...(Number.isInteger(port) && port >= 1 && port <= 65_535 ? { port } : {}),
		...(form.user ? { user: form.user } : {}),
		...(form.workspaceRoot ? { workspaceRoot: form.workspaceRoot } : {}),
	});
	return true;
}

async function saveSshConfigHost(entry: ComputeSshConfigHost): Promise<void> {
	try {
		const jumpHosts = (entry.proxyJump ?? "")
			.split(",")
			.map((item) => item.trim())
			.filter((item) => /^[A-Za-z0-9._-]+$/.test(item));
		await useComputeStore.getState().saveHost({
			alias: entry.alias,
			displayName: entry.alias,
			kind: "ssh",
			...(entry.hostname ? { endpoint: entry.hostname } : {}),
			...(entry.port ? { port: entry.port } : {}),
			...(entry.user ? { user: entry.user } : {}),
			...(entry.identityFiles[0] ? { identityFile: entry.identityFiles[0] } : {}),
			...(jumpHosts.length ? { jumpHosts } : {}),
		});
	} catch (reason) {
		useComputeStore.setState({ error: reason instanceof Error ? reason.message : String(reason) });
	}
}

export function useComputeActions() {
	const store = useComputeStore.getState();
	const [probeSignal, setProbeSignal] = useState(0);
	const [terminalId, setTerminalId] = useState<string | null>(null);
	const [terminalInput, setTerminalInput] = useState("");
	const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
	const [hostForm, setHostForm] = useState<HostFormState>(EMPTY_HOST_FORM);
	const [checkedHostIds, setCheckedHostIds] = useState<Set<string>>(() => new Set());
	const [previewHostId, setPreviewHostId] = useState<string | null>(null);
	const ssh = useSshDiscovery();

	return {
		...ssh,
		probeSignal,
		terminalId,
		setTerminalId,
		terminalInput,
		setTerminalInput,
		selectedJobId,
		setSelectedJobId,
		hostForm,
		setHostForm,
		checkedHostIds,
		previewHostId,
		setPreviewHostId,
		addManualHost: async (event: FormEvent) => {
			event.preventDefault();
			if (await saveManualHost(hostForm)) setHostForm(EMPTY_HOST_FORM);
		},
		addSshConfigHost: saveSshConfigHost,
		cancelJob: store.cancelJob,
		removeHost: store.removeHost,
		closeTerminal: store.closeTerminal,
		loadLogs: store.loadLogs,
		refreshAll: () => {
			setProbeSignal((value) => value + 1);
			void Promise.all([store.refresh(), store.refreshJobs()]);
		},
		checkEnvironment: async (host: ComputeHost) => {
			await store.probeHost(host.id);
			setCheckedHostIds((ids) => new Set(ids).add(host.id));
		},
		startTerminal: async (host: ComputeHost) => {
			const opened = await store.openTerminal({ hostId: host.id, mode: "shell" });
			setTerminalId(opened.id);
		},
		confirmAndRun: async (host: ComputeHost) => {
			await store.submitJob({
				hostId: host.id,
				idempotencyKey: `rnaseq-plan:${host.id}:${new Date().toISOString().slice(0, 10)}`,
				workflow: { name: "nf-core/rnaseq", version: "3.18.0", source: "nf-core" },
				resources: { cpus: 2, wallTimeSeconds: 3600 },
				outputs: ["multiqc_report.html", "counts.tsv"],
			});
			setPreviewHostId(null);
		},
	};
}
