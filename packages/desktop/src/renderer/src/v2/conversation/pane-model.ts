import { basenameOf, type DeliveredFile } from "@drone/shared";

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
	const norm = path.replaceAll("\\", "/");
	const root = cwd?.replaceAll("\\", "/").replace(/\/+$/, "");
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
