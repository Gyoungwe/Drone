import { realpath } from "node:fs/promises";
import type { PluginRootGrant } from "./file-capabilities";

/**
 * 按路径找已登记的根（`roots.resolve`）。登记时根路径已经 realpath 过（macOS 的 `/tmp` → `/private/tmp`），
 * 查找这边也先 realpath 再精确比对，两种写法互相找得到；路径不存在时按原样比。只认整根相等：
 * 子目录、或经符号链接指到根以外的路径都找不到，不放宽授权范围。
 */
export async function findGrantedRoot<T extends Pick<PluginRootGrant, "path" | "kind">>(
	roots: Iterable<T>,
	input: { path: string; kind: T["kind"] },
): Promise<T | undefined> {
	const canonical = await realpath(input.path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") return input.path;
		throw error;
	});
	for (const root of roots) if (root.path === canonical && root.kind === input.kind) return root;
	return undefined;
}
