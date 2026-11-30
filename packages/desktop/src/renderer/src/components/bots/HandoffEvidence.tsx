import type { HandoffEvidence } from "@drone/shared";
import { useT } from "../../i18n";
import { useUiStore } from "../../stores/ui";
import { BotText, cleanBotText } from "./BotText";

/** 文件路径最多显示多少字（只防撑破布局）。 */
const PATH_MAX = 300;

/**
 * 能交给打开文件的写法：只收逐段都是普通名字的相对路径。绝对路径、`..`、反斜杠、冒号（协议名、盘符）、
 * 看不见的字符都不开；`%` 转义成 `%25`，打开文件那边解码一次后仍是原样的文件名，拼不出别的路径。
 */
export function openableHref(path: string): string | null {
	const parts = path.split("/");
	const plain = (part: string) =>
		part !== "" && part !== "." && part !== ".." && !/[\\:]/u.test(part) && cleanBotText(part, true) === part;
	return parts.every(plain) ? path.replaceAll("%", "%25") : null;
}

type FileEvidence = Extract<HandoffEvidence, { kind: "file" }>;
type OutputEvidence = Extract<HandoffEvidence, { kind: "output" }>;

function useLocation(item: FileEvidence): string {
	const t = useT();
	return [
		item.sheet && t("handoffs.evidence.sheet", { name: cleanBotText(item.sheet, true) }),
		item.row && t("handoffs.evidence.row", { n: item.row }),
		item.line && t("handoffs.evidence.line", { n: item.line }),
		item.column && t("handoffs.evidence.column", { n: item.column }),
	]
		.filter(Boolean)
		.join(" · ");
}

/** 文件类依据：标签 + 相对路径（可点开，用资源预览）+ 位置。 */
function FileItem({ item, cwd }: { item: FileEvidence; cwd: string | null }) {
	const t = useT();
	const open = useUiStore((s) => s.openResourcePreview);
	const path = cleanBotText(item.path, true).slice(0, PATH_MAX);
	const where = useLocation(item);
	const href = openableHref(item.path);
	const pathClass = "font-mono text-[11px] [overflow-wrap:anywhere]";
	return (
		<span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
			<BotText text={item.label} oneLine limit={160} className="text-ink-2" />
			{cwd && href ? (
				<button
					type="button"
					className={`${pathClass} text-left text-accent hover:underline`}
					title={t("handoffs.evidence.open", { path })}
					onClick={() => open({ href, cwd, label: path, confineToCwd: true })}
				>
					{path}
				</button>
			) : (
				<span
					className={`${pathClass} text-ink-dim`}
					title={t(cwd ? "handoffs.evidence.notOpenable" : "handoffs.evidence.noProject")}
				>
					{path}
				</span>
			)}
			{where && <span className="text-[11px] text-ink-faint">{where}</span>}
		</span>
	);
}

/** 输出类依据：命令 + 节选（截断时标明）。 */
function OutputItem({ item }: { item: OutputEvidence }) {
	const t = useT();
	return (
		<span className="block min-w-0">
			<BotText text={item.label} oneLine limit={160} className="text-ink-2" />
			<span className="mt-0.5 flex min-w-0 gap-1 text-[11px] text-ink-faint">
				{t("handoffs.evidence.command")}：
				<BotText text={item.command} oneLine limit={200} className="font-mono text-ink-dim" />
			</span>
			<span className="mt-0.5 block text-[11px] text-ink-faint">{t("handoffs.evidence.excerpt")}</span>
			<pre className="max-h-40 overflow-auto rounded bg-hover p-2 font-mono text-[11px] whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]">
				{cleanBotText(item.excerpt)}
			</pre>
			{item.truncated && (
				<span className="block text-[11px] text-warn">{t("handoffs.evidence.truncated")}</span>
			)}
		</span>
	);
}

export function EvidenceList({ items, cwd }: { items: readonly HandoffEvidence[]; cwd: string | null }) {
	const t = useT();
	if (items.length === 0) return null;
	return (
		<div className="mt-2">
			<p className="text-[11px] text-ink-faint">{t("handoffs.report.evidence")}</p>
			<ul className="mt-0.5 space-y-1">
				{items.map((item, index) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: 依据没有编号，顺序固定
					<li key={index} className="min-w-0 border-l-2 border-border pl-2">
						{item.kind === "file" ? (
							<FileItem item={item} cwd={cwd} />
						) : item.kind === "output" ? (
							<OutputItem item={item} />
						) : (
							<BotText text={item.label} oneLine limit={160} className="text-ink-2" />
						)}
					</li>
				))}
			</ul>
		</div>
	);
}
