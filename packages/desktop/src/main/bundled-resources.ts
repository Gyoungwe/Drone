import { join } from "node:path";
import { app } from "electron";
import { BUNDLED_BOT_DIGESTS } from "./bundled-bots-manifest";

/** 随包资源目录：安装包里在 resourcesPath 下（electron-builder extraResources），开发时在 packages/desktop/resources 下。 */
export function bundledResourcePath(name: string): string {
	return app.isPackaged ? join(process.resourcesPath, name) : join(__dirname, "../../resources", name);
}

/** 随包 bot 定义：目录 + 编进代码的摘要清单；后端只把清单相符的文件当作自带。 */
export function bundledBots(): { dir: string; digests: Readonly<Record<string, string>> } {
	return { dir: bundledResourcePath("bots"), digests: BUNDLED_BOT_DIGESTS };
}
