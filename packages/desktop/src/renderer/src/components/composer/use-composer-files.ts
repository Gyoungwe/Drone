import type { ImageInput } from "@drone/shared";
import { getPi } from "../../api";
import { pushToast } from "../../stores/toasts";

interface ComposerFilesOptions {
	cwd: string | null;
	activeSessionId: string | null;
	readOnly: boolean;
	imagesSupported: boolean;
	setImages: (updater: (prev: ImageInput[]) => ImageInput[]) => void;
	setAttachments: (updater: (prev: string[]) => string[]) => void;
	showFeedback: (message: string, tone?: "info" | "warn") => void;
}

/** Resolve a dropped path to the existing @-file reference shape. */
function projectRelativePath(cwd: string | null, sourcePath: string): string | null {
	if (!cwd) return null;
	const normalize = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/, "");
	const root = normalize(cwd);
	const candidate = normalize(sourcePath);
	const prefix = `${root}/`;
	if (candidate === root || !candidate.toLowerCase().startsWith(prefix.toLowerCase())) return null;
	return candidate.slice(prefix.length);
}

/** text/uri-list 里的 file:// 路径（部分桌面壳拖文件只给 URI） */
function droppedUriPaths(data: DataTransfer): string[] {
	return data
		.getData("text/uri-list")
		.split(/\r?\n/)
		.map((uri) => uri.trim())
		.filter((uri) => uri && !uri.startsWith("#"))
		.flatMap((uri) => {
			try {
				const parsed = new URL(uri);
				if (parsed.protocol !== "file:") return [];
				const path = decodeURIComponent(parsed.pathname);
				return [/^\/[a-zA-Z]:\//.test(path) ? path.slice(1) : path];
			} catch {
				return [];
			}
		});
}

/**
 * 输入框的图片与文件入口：+ 选图、粘贴截图、拖入文件。
 * 图片按模型能力门控（纯文本模型拦截并提示）；项目内文件转成 @ 引用，项目外文件由主进程复制进会话附件区。
 */
export function useComposerFiles(options: ComposerFilesOptions) {
	const { cwd, activeSessionId, readOnly, imagesSupported, setImages, setAttachments, showFeedback } =
		options;

	const handleFiles = (files: FileList | File[] | null) => {
		if (!files || files.length === 0) return;
		// 图片门控入口防御：+ 按钮/粘贴之外的路径不再存在，仍早退兜底
		if (!imagesSupported) return;
		for (const file of Array.from(files)) {
			if (!file.type.startsWith("image/")) continue;
			const reader = new FileReader();
			reader.onload = () => {
				const result = reader.result;
				if (typeof result !== "string") return;
				const comma = result.indexOf(",");
				if (comma === -1) return;
				setImages((prev) => [...prev, { data: result.slice(comma + 1), mimeType: file.type }]);
			};
			reader.readAsDataURL(file);
		}
	};

	/** 截图/复制图片后 Ctrl+V 粘贴到输入框 */
	const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
		const items = e.clipboardData?.items;
		if (!items) return;
		const files: File[] = [];
		for (const item of items) {
			if (item.type.startsWith("image/")) {
				const file = item.getAsFile();
				if (file) files.push(file);
			}
		}
		if (files.length === 0) return;
		// 图片门控：纯文本模型拦截粘贴（默认行为可能把图片数据塞进文本框，必须 preventDefault）
		e.preventDefault();
		if (!imagesSupported) {
			pushToast("warning", "composer.imageUnsupported");
			return;
		}
		handleFiles(files);
	};

	/** 单个路径 → @ 引用：项目内取相对路径，项目外交主进程复制 */
	const importPath = async (sourcePath: string): Promise<string | null> => {
		const relative = projectRelativePath(cwd, sourcePath);
		if (relative) return relative;
		try {
			return (await getPi().importDroppedFile(sourcePath, activeSessionId ?? "new-session")).path;
		} catch (error) {
			showFeedback(error instanceof Error ? error.message : String(error), "warn");
			return null;
		}
	};

	/** Native files are copied by main for paths outside the current project. */
	const handleDrop = async (event: React.DragEvent<HTMLElement>) => {
		event.preventDefault();
		if (readOnly) return;
		const files = Array.from(event.dataTransfer.files || []);
		const uriPaths = droppedUriPaths(event.dataTransfer);
		if (files.length === 0 && uriPaths.length === 0) return;
		const imported: string[] = [];
		for (const [index, file] of files.entries()) {
			if (file.type.startsWith("image/")) {
				handleFiles([file]);
				continue;
			}
			const sourcePath = (file as File & { path?: string }).path || uriPaths[index];
			const path = sourcePath ? await importPath(sourcePath) : null;
			if (path) imported.push(path);
		}
		// Some desktop shells expose only text/uri-list for a file drag. Reuse the
		// same project-reference/copy path for any URI without a File entry.
		for (const sourcePath of uriPaths.slice(files.length)) {
			const path = await importPath(sourcePath);
			if (path) imported.push(path);
		}
		if (imported.length) setAttachments((prev) => [...new Set([...prev, ...imported])]);
	};

	/** 回形针选的本地文件：同拖入一样转成 @ 引用（项目内相对路径 / 项目外复制进会话附件区） */
	const attachPath = async (sourcePath: string) => {
		const path = await importPath(sourcePath);
		if (path) setAttachments((prev) => [...new Set([...prev, path])]);
	};

	return { handleFiles, handlePaste, handleDrop, attachPath };
}
