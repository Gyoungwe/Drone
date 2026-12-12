import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	mergeWithDefaults,
	type PermissionConfig,
	parseConfig,
	permissionConfigPath,
} from "@gyoungwe/drone-contracts/permissions";

function resolveReadableConfigPath(agentDir: string): string {
	const current = permissionConfigPath(agentDir);
	if (existsSync(current)) return current;
	const legacy = join(agentDir, "permissions.json");
	return existsSync(legacy) ? legacy : current;
}

/** 读取权限配置；文件不存在或非法时回退默认配置 */
export function loadPermissionConfig(agentDir: string): PermissionConfig {
	const path = resolveReadableConfigPath(agentDir);
	if (!existsSync(path)) return mergeWithDefaults({});
	try {
		const raw = JSON.parse(readFileSync(path, "utf-8"));
		return mergeWithDefaults(parseConfig(raw));
	} catch {
		return mergeWithDefaults({});
	}
}

/** mtime+size 缓存的配置读取：扩展在每次 tool_call 前调用，开关/规则修改即时生效。 */
export function createPermissionConfigLoader(agentDir: string): () => PermissionConfig {
	let cached:
		| { path: string; mtimeMs: number | null; size: number | null; config: PermissionConfig }
		| undefined;
	return () => {
		const path = resolveReadableConfigPath(agentDir);
		let mtimeMs: number | null = null;
		let size: number | null = null;
		try {
			const st = statSync(path);
			mtimeMs = st.mtimeMs;
			size = st.size;
		} catch {
			mtimeMs = null;
			size = null;
		}
		if (cached && cached.path === path && cached.mtimeMs === mtimeMs && cached.size === size)
			return cached.config;
		const config = loadPermissionConfig(agentDir);
		cached = { path, mtimeMs, size, config };
		return config;
	};
}
