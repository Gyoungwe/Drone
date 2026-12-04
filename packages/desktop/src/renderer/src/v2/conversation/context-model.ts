import type { ContextSegmentInfo } from "@drone/shared";
import type { MessageKey } from "../../i18n";
import { formatTokenCount } from "../../lib/format";

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

/** 12345 → 12.3k；100k 以上不带小数。 */
export function formatTokens(n: number): string {
	return formatTokenCount(n, { millions: false, roundAbove100k: true });
}

const SECTION_NAMES = new Set([
	"preamble",
	"tools",
	"rules",
	"docs",
	"addendum",
	"cwd",
	"project_context",
	"skills",
]);
const isSectionName = (
	name: string,
): name is "preamble" | "tools" | "rules" | "docs" | "addendum" | "cwd" | "project_context" | "skills" =>
	SECTION_NAMES.has(name);

/** 路径的最后两级（`proj/AGENTS.md`），同名说明文件也分得开。 */
const shortPath = (path: string) => path.split(/[\\/]/u).filter(Boolean).slice(-2).join("/") || path;

/** 只有对话类的段需要种类小标（你 / 宿主注入、调用 / 输出 / 命令、压缩 / 分支摘要），其余与所在分类重复。 */
const CHIP_KINDS = new Set<ContextSegmentInfo["kind"]>([
	"user",
	"custom",
	"toolCall",
	"toolResult",
	"bash",
	"compaction",
	"branch",
]);
export const showsKindChip = (kind: ContextSegmentInfo["kind"]) => CHIP_KINDS.has(kind);

/** 段在列表里显示的名字：提示词段用译名，说明文件取文件名，空摘录按有无图片给说明。 */
export function segmentLabel(segment: ContextSegmentInfo, t: Translate): string {
	if (segment.kind === "memory" && !segment.label) return t("message.v2.panel.ctx.withheld");
	if (segment.kind === "section" && isSectionName(segment.label))
		return t(`message.v2.panel.ctx.section.${segment.label}`);
	const images = segment.images ? t("message.v2.panel.ctx.imagesN", { n: segment.images }) : "";
	const label = segment.kind === "file" ? shortPath(segment.label) : segment.label;
	if (!label) return images || t("message.v2.panel.ctx.noText");
	return images ? `${label} · ${images}` : label;
}
