import { stripBom } from "@gyoungwe/drone-contracts";
import { JsonStore } from "../json-store";

export type JsonObject = Record<string, unknown>;

/**
 * 轻量词法扫描剥离前导 UTF-8 BOM 与 JSONC 注释（`//` 单行与 `/* ... *\/` 块注释），
 * 跳过双引号字符串内部（含转义），并正确处理 EOF 无换行的 `//` 注释。
 */
export function stripJsonComments(raw: string): string {
	const source = stripBom(raw);
	let out = "";
	let i = 0;
	let inString = false;
	while (i < source.length) {
		const ch = source[i];
		const next = source[i + 1];
		if (inString) {
			out += ch;
			if (ch === "\\" && i + 1 < source.length) {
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
			while (i < source.length && source[i] !== "\n") i += 1;
		} else if (ch === "/" && next === "*") {
			i += 2;
			while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
			if (i < source.length) i += 2;
		} else {
			out += ch;
			i += 1;
		}
	}
	return out;
}

/** 解析 JSONC 并校验顶层必须为普通对象（拒绝 null / 数组 / 原始类型，防坏值被当对象写回覆盖配置）。 */
export function parseJsoncObject(raw: string): JsonObject {
	const parsed: unknown = JSON.parse(stripJsonComments(raw));
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new SyntaxError("Expected a JSON object at top level");
	}
	return parsed as JsonObject;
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
		parse: parseJsoncObject,
	});
}

/** 纯读（损坏/缺失回退 {}）；写路径一律走 jsonStoreFor(...).update —— 损坏拒写防全量配置丢失 */
export async function readJsonFile(path: string): Promise<JsonObject> {
	return jsonStoreFor(path).read();
}
