import {
	basenameOf,
	type DeliveredFile,
	type MemoryEntries,
	type MemoryEntryView,
	type UIMessage,
} from "@drone/shared";

/** 工作目录里的一件产物：显示名（去掉扩展名）+ 大写扩展名 + 是否图片（决定图标）。 */
export interface OutputFile {
	path: string;
	title: string;
	name: string;
	ext: string;
	image: boolean;
}

/** 一个产物文件夹（相对工作目录；直接放在根下的叫 "."）。 */
export interface OutputFolder {
	dir: string;
	files: OutputFile[];
}

const IMAGE_EXT = new Set(["PNG", "JPG", "JPEG", "GIF", "WEBP", "SVG", "TIF", "TIFF", "BMP"]);

export function outputFile(file: DeliveredFile): OutputFile {
	const base = basenameOf(file.path);
	const dot = base.lastIndexOf(".");
	const ext = dot > 0 ? base.slice(dot + 1).toUpperCase() : "";
	return {
		path: file.path,
		title: file.title,
		name: dot > 0 ? base.slice(0, dot) : base,
		ext,
		image: IMAGE_EXT.has(ext),
	};
}

/** 路径相对工作目录的文件夹部分（工作目录外的绝对路径保留原目录）。 */
export function folderOf(path: string, cwd: string | null): string {
	const norm = path.replace(/\\/g, "/");
	const root = cwd?.replace(/\\/g, "/").replace(/\/+$/, "");
	const rel = root && norm.startsWith(`${root}/`) ? norm.slice(root.length + 1) : norm;
	const cut = rel.lastIndexOf("/");
	return cut > 0 ? rel.slice(0, cut) : ".";
}

/** 本会话交付过的文件按文件夹分组；最近交付的文件夹排前，夹内按交付先后。 */
export function outputFolders(files: readonly DeliveredFile[], cwd: string | null): OutputFolder[] {
	const byDir = new Map<string, OutputFile[]>();
	for (const file of files) {
		const dir = folderOf(file.path, cwd);
		byDir.set(dir, [...(byDir.get(dir) ?? []), outputFile(file)]);
	}
	return [...byDir.entries()].reverse().map(([dir, list]) => ({ dir, files: list }));
}

/** 本会话里用户发出的图片（上传），按出现先后编号。 */
export function uploadedImages(
	messages: readonly UIMessage[],
): { key: string; src: string; index: number }[] {
	const out: { key: string; src: string; index: number }[] = [];
	for (const message of messages) {
		if (message.kind !== "user") continue;
		for (const [i, image] of message.images.entries())
			out.push({
				key: `${message.id}:${i}`,
				src: `data:${image.mimeType};base64,${image.data}`,
				index: out.length + 1,
			});
	}
	return out;
}

/** 进上下文的记忆：文件型条目（项目层在前，再全局层），最多 limit 条。 */
export function contextMemories(entries: MemoryEntries | null, limit = 6): MemoryEntryView[] {
	if (!entries) return [];
	return [...(entries.project ?? []), ...entries.global]
		.filter((entry) => entry.kind === "file")
		.slice(0, limit);
}

/**
 * Pi 加载的一份说明文件归哪一层：就在工作目录 = 项目，在工作目录的上级 = 上级目录（带目录名），
 * 其余（agent 目录）= 全局。只用于显示。
 */
export function instructionScope(
	path: string,
	cwd: string | null,
): { scope: "project" | "parent" | "global"; file: string; dir: string } {
	const norm = path.replace(/\\/g, "/");
	const cut = norm.lastIndexOf("/");
	const dir = cut > 0 ? norm.slice(0, cut) : "/";
	const file = norm.slice(cut + 1);
	const root = cwd?.replace(/\\/g, "/").replace(/\/+$/, "") ?? "";
	if (root && dir === root) return { scope: "project", file, dir };
	if (root && (root.startsWith(`${dir}/`) || dir === "/")) return { scope: "parent", file, dir };
	return { scope: "global", file, dir };
}
