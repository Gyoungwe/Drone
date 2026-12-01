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
 * 两种写法对不上就找不到根。这里只换写法：仅对与会话目录有包含关系的根，沿等价前缀（`realpath(to) === from`）
 * 改用会话一侧的写法，并逐条核实改写后的路径 `realpath` 仍落回原根。授权不变：`roots.resolve` 两边仍按 realpath 比。
 */
export async function callerSpelling(scope: PluginRuntimeScope): Promise<(path: string) => Promise<string>> {
	if (scope.kind === "application") return async (path) => path;
	const spoken = resolve(scope.workspaceDirectory);
	const real = await realpath(spoken).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") return spoken;
		throw error;
	});
	if (real === spoken) return async (path) => path;
	const [from, to] = await shortestEquivalentPrefix(real, spoken);
	return async (path) => {
		if (!isRelatedPath(path, real)) return path;
		const candidate = rewritePrefix(path, from, to);
		if (candidate === path) return path;
		const resolved = await realpath(candidate).catch(() => undefined);
		return resolved === path ? candidate : path;
	};
}

function isRelatedPath(path: string, real: string): boolean {
	if (path === real) return true;
	const pathPrefix = path.endsWith(sep) ? path : `${path}${sep}`;
	const realPrefix = real.endsWith(sep) ? real : `${real}${sep}`;
	return path.startsWith(realPrefix) || real.startsWith(pathPrefix);
}

function rewritePrefix(path: string, from: string, to: string): string {
	if (path === from) return to;
	const prefix = from.endsWith(sep) ? from : `${from}${sep}`;
	if (!path.startsWith(prefix)) return path;
	const rest = path.slice(prefix.length);
	return to.endsWith(sep) ? `${to}${rest}` : `${to}${sep}${rest}`;
}

/** 去掉共同结尾段，但每退一步都核对 `realpath(to) === from`，避免把非等价父目录（如 `/private` 与 `/`）错当别名。 */
async function shortestEquivalentPrefix(real: string, spoken: string): Promise<[string, string]> {
	const a = real.split(sep);
	const b = spoken.split(sep);
	while (a.length > 1 && b.length > 1 && a.at(-1) === b.at(-1)) {
		const nextFrom = a.slice(0, -1).join(sep) || sep;
		const nextTo = b.slice(0, -1).join(sep) || sep;
		const nextReal = await realpath(nextTo).catch(() => undefined);
		if (nextReal !== nextFrom) break;
		a.pop();
		b.pop();
	}
	return [a.join(sep) || sep, b.join(sep) || sep];
}
