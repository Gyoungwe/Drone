/** 置顶键与持久化解析（P6）。 */
export interface SearchItem {
	kind: "task" | "project";
	/** task: sessionId；project: cwd */
	id: string;
	title: string;
	subtitle?: string;
	pinned: boolean;
	lastActive: number;
}

export function pinKey(kind: SearchItem["kind"], id: string): string {
	return `${kind}:${id}`;
}

/** 解析持久化的置顶列表，丢弃非法项。 */
export function parsePins(raw: string | null): string[] {
	try {
		const value = raw ? (JSON.parse(raw) as unknown) : [];
		return Array.isArray(value)
			? [...new Set(value.filter((v): v is string => typeof v === "string" && /^(task|project):./.test(v)))]
			: [];
	} catch {
		return [];
	}
}
