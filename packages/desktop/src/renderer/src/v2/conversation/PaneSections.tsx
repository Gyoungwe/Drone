import type { MemoryEntryView } from "@drone/shared";
import { type ReactNode, useState } from "react";
import { ChevronDownIcon, FileIcon, ImageFileIcon, MemoryIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { isDailyCwd } from "../../lib/daily";
import { useUiStore } from "../../stores/ui";
import { instructionScope, type OutputFile, type OutputFolder } from "./pane-model";

const baseName = (path: string) => path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;

/** 一节：标题 + 折叠箭头（点标题收起 / 展开），右侧可挂小工具；节与节之间一条细线 */
export function Fold(props: { title: string; tool?: ReactNode; children: ReactNode; testId?: string }) {
	const [open, setOpen] = useState(true);
	return (
		<section className="v2-fold" data-testid={props.testId}>
			<div className="v2-fold-head">
				<button type="button" className="v2-fold-title" aria-expanded={open} onClick={() => setOpen(!open)}>
					{props.title}
					<ChevronDownIcon size={12} className={open ? "" : "-rotate-90"} />
				</button>
				{props.tool}
			</div>
			{open && <div className="v2-fold-body">{props.children}</div>}
		</section>
	);
}

/** 树里的一个可折叠节点（文件夹）：箭头 + 名称，子项缩进 */
function Branch({
	label,
	defaultOpen,
	children,
}: {
	label: string;
	defaultOpen: boolean;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(defaultOpen);
	return (
		<div className="v2-tree-branch">
			<button type="button" className="v2-tree-node" aria-expanded={open} onClick={() => setOpen(!open)}>
				<ChevronDownIcon size={12} className={open ? "" : "-rotate-90"} />
				<span className="truncate">{label}</span>
			</button>
			{open && <div className="v2-tree-children">{children}</div>}
		</div>
	);
}

/** 一行文件 / 条目：方形图标格 + 名称 · 补充（等宽灰字） */
export function TileRow(props: {
	icon: ReactNode;
	name: string;
	note?: string;
	title?: string;
	onClick?: () => void;
}) {
	const body = (
		<>
			<span className="v2-tile" aria-hidden="true">
				{props.icon}
			</span>
			<span className="v2-tile-name">
				{props.name}
				{props.note && <span className="v2-tile-note"> · {props.note}</span>}
			</span>
		</>
	);
	return props.onClick ? (
		<button type="button" className="v2-tile-row" title={props.title} onClick={props.onClick}>
			{body}
		</button>
	) : (
		<div className="v2-tile-row" title={props.title}>
			{body}
		</div>
	);
}

function FileRow({ file, cwd }: { file: OutputFile; cwd: string | null }) {
	const open = () =>
		useUiStore.getState().openResourcePreview({ href: file.path, cwd: cwd ?? undefined, label: file.title });
	return (
		<TileRow
			icon={file.image ? <ImageFileIcon size={14} /> : <FileIcon size={14} />}
			name={file.name}
			note={file.ext}
			title={file.title === file.name ? file.path : `${file.title} — ${file.path}`}
			onClick={open}
		/>
	);
}

/** Pi 加载的一份说明文件：项目说明 / 上级目录 xx / 全局说明 · 文件名；点开 = 右侧栏预览 */
function InstructionRow({ path, cwd }: { path: string; cwd: string | null }) {
	const t = useT();
	const { scope, file, dir } = instructionScope(path, cwd);
	const name =
		scope === "parent"
			? t("message.v2.panel.instructionsParent", { dir: baseName(dir) || "/" })
			: t(scope === "global" ? "message.v2.panel.instructionsGlobal" : "message.v2.panel.instructions");
	return (
		<TileRow
			icon={<FileIcon size={14} />}
			name={name}
			note={file}
			title={path}
			onClick={() => useUiStore.getState().openResourcePreview({ href: path, label: file })}
		/>
	);
}

/**
 * 「工作目录」：项目根下列 Pi 为本会话加载的说明文件（全局 agent 目录 + 工作目录及各级上级的 AGENTS.md 等），
 * 再列本会话交付过的文件按文件夹分组；最近交付的那个文件夹默认展开，点文件 = 右侧栏预览。
 */
export function FoldersTree(props: {
	cwd: string | null;
	instructions: readonly string[];
	folders: readonly OutputFolder[];
}) {
	const t = useT();
	const { cwd } = props;
	const rootName = !cwd || isDailyCwd(cwd) ? t("message.v2.panel.dailyRoot") : baseName(cwd);
	return (
		<div className="v2-tree">
			<Branch label={rootName} defaultOpen>
				{props.instructions.length ? (
					props.instructions.map((path) => <InstructionRow key={path} path={path} cwd={cwd} />)
				) : (
					<p className="v2-sync-empty">{t("message.v2.panel.noInstructions")}</p>
				)}
			</Branch>
			{props.folders.map((folder, i) => (
				<Branch key={folder.dir} label={folder.dir === "." ? rootName : folder.dir} defaultOpen={i === 0}>
					{folder.files.map((file) => (
						<FileRow key={file.path} file={file} cwd={cwd} />
					))}
				</Branch>
			))}
		</div>
	);
}

/** 「上下文」：本会话上传的图片与进上下文的记忆（点记忆 = 去「知识与记忆」页的记忆层） */
export function ContextList(props: {
	uploads: readonly { key: string; src: string; index: number }[];
	memories: readonly MemoryEntryView[];
}) {
	const t = useT();
	const openMemory = () => useUiStore.getState().setView("memory");
	if (!props.uploads.length && !props.memories.length)
		return <p className="v2-sync-empty">{t("message.v2.panel.noContext")}</p>;
	return (
		<>
			{props.uploads.length > 0 && <div className="v2-ctx-label">{t("message.v2.panel.uploads")}</div>}
			{props.uploads.map((image) => (
				<TileRow
					key={image.key}
					icon={<img src={image.src} alt="" className="v2-tile-img" />}
					name={t("message.v2.panel.imageN", { n: image.index })}
				/>
			))}
			{props.memories.length > 0 && <div className="v2-ctx-label">{t("message.v2.panel.memory")}</div>}
			{props.memories.map((entry) => (
				<TileRow
					key={`${entry.layer}:${entry.title}`}
					icon={<MemoryIcon size={14} />}
					name={entry.title}
					title={entry.description || entry.title}
					onClick={openMemory}
				/>
			))}
		</>
	);
}
