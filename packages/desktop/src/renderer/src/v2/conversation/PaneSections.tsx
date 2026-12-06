import { localResourceHref } from "@drone/shared";
import { type MouseEvent, type ReactNode, useState } from "react";
import { ChevronDownIcon, FileIcon, ImageFileIcon } from "../../components/icons";
import { contextMenuHandler } from "../../components/ui/ContextMenu";
import { buildFileMenu } from "../../components/ui/file-menu";
import { useT } from "../../i18n";
import { isDailyCwd } from "../../lib/daily";
import { useUiStore } from "../../stores/ui";
import type { OutputFile, OutputFolder } from "./pane-model";

const baseName = (path: string) => path.split(/[\\/]/u).findLast(Boolean) ?? path;

/** 一节：标题 + 折叠箭头（点标题收起 / 展开），右侧可挂小工具；节与节之间一条细线 */
export function Fold(props: {
	title: string;
	tool?: ReactNode;
	children: ReactNode;
	testId?: string;
	defaultOpen?: boolean;
}) {
	const [open, setOpen] = useState(props.defaultOpen ?? true);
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
	onContextMenu?: (e: MouseEvent<HTMLElement>) => void;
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
		<button
			type="button"
			className="v2-tile-row"
			title={props.title}
			onClick={props.onClick}
			onContextMenu={props.onContextMenu}
		>
			{body}
		</button>
	) : (
		<div className="v2-tile-row" title={props.title}>
			{body}
		</div>
	);
}

function FileRow({ file, cwd }: { file: OutputFile; cwd: string | null }) {
	const t = useT();
	const href = localResourceHref(file.path) ?? file.path;
	const label = file.title || file.name;
	const ready = t("message.v2.deliverables.ready");
	const note = file.ext ? `${file.ext} · ${ready}` : ready;
	const open = () => useUiStore.getState().openResourcePreview({ href, cwd: cwd ?? undefined, label });
	return (
		<TileRow
			icon={file.image ? <ImageFileIcon size={14} /> : <FileIcon size={14} />}
			name={label}
			note={note}
			title={file.title === file.name ? file.path : `${file.title} — ${file.path}`}
			onClick={open}
			onContextMenu={contextMenuHandler(() => buildFileMenu({ path: href, cwd: cwd ?? undefined }, t))}
		/>
	);
}

/**
 * 「工作目录」：本会话交付过的文件按文件夹分组；最近交付的那个文件夹默认展开，点文件 = 右侧栏预览。
 * Pi 加载的说明文件在「上下文」页的「说明文件」分项里（T734），这里不重复。
 */
export function FoldersTree(props: { cwd: string | null; folders: readonly OutputFolder[] }) {
	const t = useT();
	const { cwd } = props;
	const rootName = !cwd || isDailyCwd(cwd) ? t("message.v2.panel.dailyRoot") : baseName(cwd);
	if (!props.folders.length) return <p className="v2-sync-empty">{t("message.v2.panel.noFiles")}</p>;
	return (
		<div className="v2-tree">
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
