import { join } from "node:path";
import { localFileKeyProtector } from "@drone/backend";
import { app } from "electron";
import { BUNDLED_BOT_DIGESTS } from "./bundled-bots-manifest";

/** 随包资源目录：安装包里在 resourcesPath 下（electron-builder extraResources），开发时在 packages/desktop/resources 下。 */
export function bundledResourcePath(name: string): string {
	return app.isPackaged
		? join(process.resourcesPath, name)
		: join(import.meta.dirname, "../../resources", name);
}

/**
 * 开发协作 skill（channel-pickup、design-handoff）只在开发版加载；安装包既不带这个目录也不加载。
 */
export function devCollaborationSkillPaths(): string[] {
	return app.isPackaged ? [] : [bundledResourcePath("skills")];
}

/** 随包 bot 定义：目录 + 编进代码的摘要清单；后端只把清单相符的文件当作自带。 */
export function bundledBots(): { dir: string; digests: Readonly<Record<string, string>> } {
	const dir = app.isPackaged
		? join(process.resourcesPath, "harness-package/node_modules/@gyoungwe/drone-harness/agents")
		: join(import.meta.dirname, "../../../harness/agents");
	return { dir, digests: BUNDLED_BOT_DIGESTS };
}

/**
 * bot 模式的宿主选项：随包定义，加上本机 0600 文件保护器（T802；不调用系统钥匙串，
 * 密钥以 0600 权限原子落盘并在运行期只留在主进程内存里，交接记录的签名靠它）。
 */
export function botHostOptions() {
	return { bundledBots: bundledBots(), hostKeyProtector: localFileKeyProtector };
}
