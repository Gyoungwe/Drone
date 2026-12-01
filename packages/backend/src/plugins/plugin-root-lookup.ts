import { realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { PluginRuntimeScope } from "@gyoungwe/plugin-api/runtime";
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

/**
 * `roots.describe` 的路径按调用会话的写法给出。插件契约里 `workspaceDirectory` 保留会话实际打开的目录
 * （可能是 macOS 的 `/tmp/…` 别名），而登记的根是 realpath（`/private/tmp/…`）；插件只能做字面包含比较，
 * 两种写法对不上就找不到根。这里只换写法：若会话目录与它的 realpath 只差一段前缀（`/tmp` ↔ `/private/tmp`），
 * 落在该 realpath 前缀下的根改用会话那一侧的前缀书写。授权不变：`roots.resolve` 两边仍按 realpath 比。
 */
export async function callerSpelling(scope: PluginRuntimeScope): Promise<(path: string) => string> {
	if (scope.kind === "application") return (path) => path;
	const spoken = resolve(scope.workspaceDirectory);
	const real = await realpath(spoken).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") return spoken;
		throw error;
	});
	if (real === spoken) return (path) => path;
	const [from, to] = differingPrefixes(real, spoken);
	return (path) =>
		path === from || path.startsWith(`${from}${sep}`) ? `${to}${path.slice(from.length)}` : path;
}

/** 去掉两条路径共同的结尾段，剩下各自不同的前缀（`/private/tmp/x` 与 `/tmp/x` → `/private/tmp`、`/tmp`）。 */
function differingPrefixes(real: string, spoken: string): [string, string] {
	const a = real.split(sep);
	const b = spoken.split(sep);
	while (a.length > 1 && b.length > 1 && a.at(-1) === b.at(-1)) {
		a.pop();
		b.pop();
	}
	return [a.join(sep) || sep, b.join(sep) || sep];
}
