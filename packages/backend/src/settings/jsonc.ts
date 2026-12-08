import { JsonStore } from "../json-store";

export type JsonObject = Record<string, unknown>;

/**
 * 轻量词法扫描剥离 JSONC 注释（`//` 单行与 `/* ... *\/` 块注释），
 * 跳过双引号字符串内部（含转义），并正确处理 EOF 无换行的 `//` 注释。
 */
export function stripJsonComments(raw: string): string {
	let out = "";
	let i = 0;
	let inString = false;
	while (i < raw.length) {
		const ch = raw[i];
		const next = raw[i + 1];
		if (inString) {
			out += ch;
			if (ch === "\\" && i + 1 < raw.length) {
				out += next;
				i += 2;
				continue;
			}
			if (ch === '"') inString = false;
			i += 1;
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			i += 1;
		} else if (ch === "/" && next === "/") {
			i += 2;
			while (i < raw.length && raw[i] !== "\n") i += 1;
		} else if (ch === "/" && next === "*") {
			i += 2;
			while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
			if (i < raw.length) i += 2;
		} else {
			out += ch;
			i += 1;
		}
	}
	return out;
}

/** auth/models 的 JsonStore：JSONC 读侧 + 损坏时 read 回退 {}（写入拒损坏由 update 保证，默认 0600 防密钥泄露） */
export function jsonStoreFor(path: string, mode = 0o600): JsonStore<JsonObject> {
	const storageId =
		path.endsWith("/auth.json") || path.endsWith("\\auth.json") ? "agent-auth" : "agent-models";
	return new JsonStore<JsonObject>({
		path,
		storageId: storageId,
		defaultValue: () => ({}),
		mode,
		parse: (raw) => JSON.parse(stripJsonComments(raw)) as JsonObject,
	});
}

/** 纯读（损坏/缺失回退 {}）；写路径一律走 jsonStoreFor(...).update —— 损坏拒写防全量配置丢失 */
export async function readJsonFile(path: string): Promise<JsonObject> {
	return jsonStoreFor(path).read();
}
