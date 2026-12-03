import type { PackageSourcePreview, PackageSourceRequest } from "@drone/shared";
import { useState } from "react";
import { getPi } from "../../api";
import { useCatalogStore } from "../../stores/catalog";
import { pushToast } from "../../stores/toasts";
import { enqueueInstalledPlugin } from "./brief-store";
import { reportFailure } from "./skill-actions";

export type PluginSource = "npm" | PackageSourceRequest["kind"];

/** npm 包装前要用户看清的：包名、将装的版本、来源（K5：安装时确认一次）。 */
export interface NpmPreview {
	packageName: string;
	version: string;
	source: string;
}

/** 读 npm 上的最新版本；查不到就不让装（不猜版本）。 */
export async function readNpmPreview(spec: string): Promise<NpmPreview> {
	const packageName = npmSpecName(spec);
	const version = (await getPi().latestPackageVersions([packageName]))[packageName];
	if (!version) throw new Error(`npm: ${packageName} not found`);
	return { packageName, version, source: `npm:${packageName}@${version}` };
}

const message = (error: unknown) => String((error as Error)?.message ?? error);

/** `npm:@scope/name` / `@scope/name` → 目录安装用的包名。 */
export function npmSpecName(spec: string): string {
	return spec.trim().replace(/^npm:/u, "");
}

/** Git = https / ssh 地址 + 可选分支或标签；本地 = 扩展文件（.ts / .js，宿主包装成包）或插件目录的绝对路径。 */
export function sourceRequest(source: "git" | "local", spec: string, ref: string): PackageSourceRequest {
	if (source === "local") return { kind: "local", path: spec.trim() };
	return { kind: "git", url: spec.trim(), ...(ref.trim() ? { ref: ref.trim() } : {}) };
}

/** 精确装预览里显示的那一版（不装安装时刻的最新版）。 */
async function installNpm({ packageName: name, version }: NpmPreview): Promise<void> {
	await useCatalogStore.getState().installCatalogPackage(name, version);
	const error = useCatalogStore.getState().installErrors[name];
	if (error) throw new Error(error);
	pushToast("info", "skillsConnections.v2.plugin.installed", name);
	void enqueueInstalledPlugin(name).catch(reportFailure);
}

/** 带预览时的 integrity 安装；内容变了或是 Drone 自家包名，宿主会拒绝，原因原样显示。 */
async function installSource(request: PackageSourceRequest, preview: PackageSourcePreview): Promise<void> {
	const { receipt } = await getPi().installPluginSource(request, preview.integrity);
	useCatalogStore.getState().recordLifecycleReceipt(receipt);
	if (receipt.status === "failed") throw new Error(receipt.error?.message ?? "Package installation failed");
	pushToast("info", "skillsConnections.v2.plugin.installed", preview.packageName);
	void enqueueInstalledPlugin(preview.packageName).catch(reportFailure);
}

/**
 * 「添加插件」：npm 先读最新版本，确认后精确安装这一版（installPackage(name, version)）；Git / 本地先 previewPluginSource 核对
 * （包名、扩展、技能、依赖、文件、提交或内容哈希、冲突），确认时把预览的 integrity 交回 installPluginSource。
 */
export function usePluginInstall(onDone: () => void) {
	const [source, setSourceState] = useState<PluginSource>("npm");
	const [spec, setSpecState] = useState("");
	const [ref, setRefState] = useState("");
	const [preview, setPreview] = useState<PackageSourcePreview | null>(null);
	const [npmPreview, setNpmPreview] = useState<NpmPreview | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const touch = (apply: () => void) => {
		apply();
		setPreview(null);
		setNpmPreview(null);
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
			if (source === "npm") setNpmPreview(await readNpmPreview(spec));
			else setPreview(await getPi().previewPluginSource(sourceRequest(source, spec, ref)));
		});
	const confirm = () =>
		work(async () => {
			if (source === "npm") {
				if (!npmPreview) return;
				await installNpm(npmPreview);
			} else if (preview) await installSource(sourceRequest(source, spec, ref), preview);
			else return;
			onDone();
		});

	return {
		source,
		setSource: (next: PluginSource) =>
			touch(() => {
				setSourceState(next);
				setSpecState("");
				setRefState("");
			}),
		spec,
		setSpec: (next: string) => touch(() => setSpecState(next)),
		ref,
		setRef: (next: string) => touch(() => setRefState(next)),
		preview,
		npmPreview,
		busy,
		error,
		read,
		confirm,
		ready: (source === "npm" ? npmPreview : preview) !== null,
		conflict: preview?.conflict ?? null,
	};
}
