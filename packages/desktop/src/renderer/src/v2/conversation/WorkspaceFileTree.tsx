import {
	basenameOf,
	type DeliveredFile,
	localResourceHref,
	type WorkspaceDirEntry,
	type WorkspaceDirListing,
} from "@drone/shared";
import { ChevronDownIcon, FileIcon, FolderIcon, ImageFileIcon } from "../../components/icons";
import { contextMenuHandler } from "../../components/ui/ContextMenu";
import { buildFileMenu } from "../../components/ui/file-menu";
import { useT } from "../../i18n";
import { isDailyCwd } from "../../lib/daily";
import { useUiStore } from "../../stores/ui";
import { MetaTag } from "../primitives";
import { outputFile } from "./pane-model";
import { isDirVisibleInExpanded, type WorkspaceTreeState } from "./use-workspace-tree";
import "./workspace-file-tree.css";

export interface WorkspaceFileTreeProps {
	cwd: string | null;
	deliveredFiles: readonly DeliveredFile[];
	tree: WorkspaceTreeState;
}

interface DeliveredIndex {
	byAbs: Map<string, DeliveredFile>;
	byRel: Map<string, DeliveredFile>;
}

function normPath(raw: string): string {
	return raw
		.replaceAll("\\", "/")
		.replaceAll(/\/+/g, "/")
		.replace(/^([a-z]):/u, (_, drive: string) => `${drive.toUpperCase()}:`)
		.replace(/\/+$/, "");
}

function toRelPath(path: string, roots: readonly string[]): string | null {
	const norm = normPath(path);
	for (const root of roots) {
		if (root && norm.startsWith(`${root}/`)) return norm.slice(root.length + 1);
	}
	return !norm.startsWith("/") && !/^[a-zA-Z]:/.test(norm) ? norm.replace(/^(?:\.\/)+/, "") : null;
}

function buildDeliveredIndex(files: readonly DeliveredFile[], roots: readonly string[]): DeliveredIndex {
	const byAbs = new Map<string, DeliveredFile>();
	const byRel = new Map<string, DeliveredFile>();
	for (const file of files) {
		byAbs.set(normPath(file.path), file);
		const rel = toRelPath(file.path, roots);
		if (rel) byRel.set(rel, file);
	}
	return { byAbs, byRel };
}

function collectVisibleSets(tree: WorkspaceTreeState): { abs: Set<string>; rel: Set<string> } {
	const abs = new Set<string>();
	const rel = new Set<string>();
	const scan = (listing: WorkspaceDirListing | undefined | null) => {
		for (const entry of listing?.entries ?? []) {
			if (entry.kind !== "file") continue;
			abs.add(normPath(entry.path));
			rel.add(entry.relativePath);
		}
	};
	scan(tree.rootListing);
	for (const dirRel of tree.expanded) {
		if (isDirVisibleInExpanded(dirRel, tree.expanded)) scan(tree.childrenByPath[dirRel]);
	}
	return { abs, rel };
}

function FileRowButton(props: {
	path: string;
	cwd: string | null;
	name: string;
	previewLabel: string;
	tooltip: string;
	isImage: boolean;
	delivered: boolean;
}) {
	const t = useT();
	const href = localResourceHref(props.path) ?? props.path;
	const open = () =>
		useUiStore
			.getState()
			.openResourcePreview({ href, cwd: props.cwd ?? undefined, label: props.previewLabel });
	return (
		<button
			type="button"
			className={`v2-wft-file-row${props.delivered ? " is-delivered" : ""}`}
			title={props.tooltip}
			onClick={open}
			onContextMenu={contextMenuHandler(() => buildFileMenu({ path: href, cwd: props.cwd ?? undefined }, t))}
		>
			<span className="v2-wft-file-icon" aria-hidden="true">
				{props.isImage ? <ImageFileIcon size={13} /> : <FileIcon size={13} />}
			</span>
			<span className="v2-wft-file-main">
				<span className="v2-wft-file-name">{props.name}</span>
			</span>
			{props.delivered && (
				<MetaTag tone="accent" className="v2-wft-delivered-tag">
					{t("message.v2.deliverables.ready")}
				</MetaTag>
			)}
		</button>
	);
}

function EntryList({
	listing,
	cwd,
	tree,
	delivered,
	ancestors,
}: {
	listing: WorkspaceDirListing;
	cwd: string | null;
	tree: WorkspaceTreeState;
	delivered: DeliveredIndex;
	ancestors: ReadonlySet<string>;
}) {
	const t = useT();
	const currentDir = normPath(listing.dir);
	const nextAncestors = ancestors.has(currentDir) ? ancestors : new Set([...ancestors, currentDir]);
	return (
		<>
			{listing.entries.map((entry) => {
				if (entry.kind === "dir") {
					return (
						<DirBranch
							key={entry.relativePath}
							entry={entry}
							cwd={cwd}
							tree={tree}
							delivered={delivered}
							ancestors={nextAncestors}
						/>
					);
				}
				const match = delivered.byRel.get(entry.relativePath) ?? delivered.byAbs.get(normPath(entry.path));
				const previewLabel = match?.title || entry.name;
				const tooltip =
					match?.title && match.title !== entry.name ? `${match.title} — ${entry.relativePath}` : entry.path;
				return (
					<FileRowButton
						key={entry.relativePath}
						path={entry.path}
						cwd={cwd}
						name={entry.name}
						previewLabel={previewLabel}
						tooltip={tooltip}
						isImage={Boolean(entry.isImage)}
						delivered={Boolean(match)}
					/>
				);
			})}
			{listing.truncated && (
				<p className="v2-wft-note" data-testid="v2-wft-truncated">
					{t("message.v2.panel.dirTruncated", { shown: listing.entries.length, total: listing.totalCount })}
				</p>
			)}
		</>
	);
}

function DirBranch({
	entry,
	cwd,
	tree,
	delivered,
	ancestors,
}: {
	entry: WorkspaceDirEntry;
	cwd: string | null;
	tree: WorkspaceTreeState;
	delivered: DeliveredIndex;
	ancestors: ReadonlySet<string>;
}) {
	const t = useT();
	const isOpen = tree.expanded.has(entry.relativePath);
	const isLoading = tree.loadingPaths.has(entry.relativePath);
	const childListing = tree.childrenByPath[entry.relativePath];
	const isCycle = Boolean(
		childListing && (ancestors.has(normPath(childListing.dir)) || ancestors.has(entry.relativePath)),
	);
	const branchAncestors = new Set([...ancestors, entry.relativePath]);
	return (
		<div className="v2-tree-branch">
			<button
				type="button"
				className="v2-wft-dir-node"
				aria-expanded={isOpen}
				title={entry.relativePath}
				onClick={() => tree.toggleDir(entry.relativePath)}
			>
				<ChevronDownIcon size={12} className={`v2-wft-dir-chevron${isOpen ? "" : " -rotate-90"}`} />
				<FolderIcon size={13} className="v2-wft-dir-icon" />
				<span className="v2-wft-dir-name">{entry.name}</span>
			</button>
			{isOpen && (
				<div className="v2-wft-children">
					{isLoading && !childListing ? (
						<p className="v2-wft-note">{t("message.v2.panel.dirLoading")}</p>
					) : isCycle ? null : childListing && childListing.entries.length === 0 ? (
						<p className="v2-wft-note">{t("message.v2.panel.dirEmpty")}</p>
					) : childListing ? (
						<EntryList
							listing={childListing}
							cwd={cwd}
							tree={tree}
							delivered={delivered}
							ancestors={branchAncestors}
						/>
					) : null}
				</div>
			)}
		</div>
	);
}

/** 真实磁盘工作目录文件树：单层懒加载 + 交付微标 + 未展开交付快捷项 + 点击预览与右键菜单。 */
export function WorkspaceFileTree({ cwd, deliveredFiles, tree }: WorkspaceFileTreeProps) {
	const t = useT();
	const roots = [
		cwd ? normPath(cwd) : "",
		tree.rootListing?.root ? normPath(tree.rootListing.root) : "",
	].filter(Boolean);
	const delivered = buildDeliveredIndex(deliveredFiles, roots);
	const visible = collectVisibleSets(tree);
	const pinnedDelivered = deliveredFiles.filter((file) => {
		if (visible.abs.has(normPath(file.path))) return false;
		const rel = toRelPath(file.path, roots);
		return !rel || !visible.rel.has(rel);
	});
	const renderPinned = (file: DeliveredFile) => {
		const label = file.title || basenameOf(file.path);
		return (
			<FileRowButton
				key={file.path}
				path={file.path}
				cwd={cwd}
				name={label}
				previewLabel={label}
				tooltip={label === file.path ? file.path : `${label} — ${file.path}`}
				isImage={outputFile(file).image}
				delivered
			/>
		);
	};

	if (!tree.supported) {
		if (pinnedDelivered.length === 0) return <p className="v2-sync-empty">{t("message.v2.panel.noFiles")}</p>;
		return (
			<div className="v2-wft" data-testid="v2-workspace-file-tree">
				{pinnedDelivered.map(renderPinned)}
			</div>
		);
	}

	const rootName = !cwd || isDailyCwd(cwd) ? t("message.v2.panel.dailyRoot") : basenameOf(cwd);
	return (
		<div className="v2-wft" data-testid="v2-workspace-file-tree">
			{pinnedDelivered.length > 0 && (
				<div className="v2-wft-pinned" data-testid="v2-wft-pinned">
					{pinnedDelivered.map(renderPinned)}
				</div>
			)}
			{tree.rootLoading && !tree.rootListing ? (
				<p className="v2-wft-note">{t("message.v2.panel.dirLoading")}</p>
			) : tree.error && !tree.rootListing ? (
				<p className="v2-wft-note">{t("message.v2.panel.dirLoadError")}</p>
			) : tree.rootListing && tree.rootListing.entries.length === 0 ? (
				pinnedDelivered.length === 0 ? (
					<p className="v2-sync-empty">{t("message.v2.panel.emptyDir")}</p>
				) : null
			) : tree.rootListing ? (
				<>
					<div className="v2-wft-root-label" title={cwd ?? undefined}>
						<FolderIcon size={12} className="v2-wft-dir-icon" />
						<span className="v2-wft-root-name">{rootName}</span>
					</div>
					<EntryList
						listing={tree.rootListing}
						cwd={cwd}
						tree={tree}
						delivered={delivered}
						ancestors={new Set<string>()}
					/>
				</>
			) : null}
		</div>
	);
}
