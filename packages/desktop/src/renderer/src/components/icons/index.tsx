import {
	Add01Icon,
	Alert02Icon,
	AlertCircleIcon,
	ArrowDown01Icon,
	ArrowDown02Icon,
	ArrowRight01Icon,
	ArrowUp02Icon,
	BookOpen01Icon,
	Brain02Icon,
	Calendar03Icon,
	Cancel01Icon,
	CloudServerIcon,
	Coffee01Icon,
	Copy01Icon,
	Delete02Icon,
	File01Icon,
	Folder01Icon,
	GitForkIcon,
	CopyCheckIcon as HiCopyCheck,
	PuzzleIcon as HiPuzzle,
	Image01Icon,
	LayoutLeftIcon,
	LayoutRightIcon,
	PencilEdit02Icon,
	Refresh01Icon,
	Robot01Icon,
	Search01Icon,
	Settings01Icon,
	Shield01Icon,
	SortByDown02Icon,
	Tick02Icon,
	Undo02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";

/**
 * 图标薄封装（U3）：统一用 Hugeicons 免费集（MIT，见 @hugeicons/core-free-icons LICENSE.md）线性图标，
 * stroke 1.5。导出名保持不变，调用方无需改动；实心停止键仍自绘。
 */

interface IconProps {
	size?: number;
	className?: string;
}

/** Hugeicons 统一入口：stroke 1.5、aria-hidden、颜色跟随 currentColor */
function Hi({ icon, size, className }: { icon: IconSvgElement; size: number; className?: string }) {
	return (
		<HugeiconsIcon
			icon={icon}
			size={size}
			strokeWidth={1.5}
			color="currentColor"
			className={className}
			aria-hidden="true"
		/>
	);
}

/** 错误包「！」：（报错卡片 glyph，severity 着色由使用方 text-err/warn/info 控制） */
export function ErrorCircleIcon({ size = 14, className }: IconProps) {
	return <Hi icon={AlertCircleIcon} size={size} className={className} />;
}

/** 盾牌（权限模式默认档 glyph） */
export function ShieldIcon({ size = 14, className }: IconProps) {
	return <Hi icon={Shield01Icon} size={size} className={className} />;
}

/** 警告三角（权限模式 fullAccess 档 glyph，warn 色常驻提醒） */
export function WarningIcon({ size = 14, className }: IconProps) {
	return <Hi icon={Alert02Icon} size={size} className={className} />;
}

/** 右箭头（错误卡展开 chevron） */
export function ChevronRightIcon({ size = 12, className }: IconProps) {
	return <Hi icon={ArrowRight01Icon} size={size} className={className} />;
}

/** 复制（详情复制） */
export function CopyIcon({ size = 12, className }: IconProps) {
	return <Hi icon={Copy01Icon} size={size} className={className} />;
}

/** 复制（消息操作行，14px 完整形状；与详情复制 CopyIcon 路径不同，保持原样） */
export function CopyActionIcon({ size = 14, className }: IconProps) {
	return <Hi icon={Copy01Icon} size={size} className={className} />;
}

/** 复制成功对勾（消息操作行复制态，14px，着色由使用方 text-ok 控制） */
export function CopyCheckIcon({ size = 14, className }: IconProps) {
	return <Hi icon={HiCopyCheck} size={size} className={className} />;
}

/** 插件贡献的导航视图（rail.view，挂钩 4）：拼图块 */
export function PuzzleIcon({ size = 15, className }: IconProps) {
	return <Hi icon={HiPuzzle} size={size} className={className} />;
}

/** 项目总览（顶栏切换项目管理页）：田字格（右上格为斜置方块）；设计稿 .local/design/icons/menu.svg */
export function ProjectsIcon({ size = 15, className }: IconProps) {
	return <Hi icon={Folder01Icon} size={size} className={className} />;
}

/** 关闭/删除（×） */
export function CloseIcon({ size = 10, className }: IconProps) {
	return <Hi icon={Cancel01Icon} size={size} className={className} />;
}

/** 日常空间标识：咖啡杯（闲聊/探索空间；白底黑字使用，与项目条目的黑底字母反相） */
export function CoffeeIcon({ size = 14, className }: IconProps) {
	return <Hi icon={Coffee01Icon} size={size} className={className} />;
}

/** codex 风格「新会话」编辑图标 */
export function ComposeIcon({ size = 14, className }: IconProps) {
	return <Hi icon={PencilEdit02Icon} size={size} className={className} />;
}

/** 加号 */
export function PlusIcon({ size = 14, className }: IconProps) {
	return <Hi icon={Add01Icon} size={size} className={className} />;
}

/** 排序（排列方式菜单） */
export function SortIcon({ size = 14, className }: IconProps) {
	return <Hi icon={SortByDown02Icon} size={size} className={className} />;
}

/** 齿轮（设置） */
export function GearIcon({ size = 14, className }: IconProps) {
	return <Hi icon={Settings01Icon} size={size} className={className} />;
}

/** Bot（左侧导航的 Bot 名册入口） */
export function BotIcon({ size = 14, className }: IconProps) {
	return <Hi icon={Robot01Icon} size={size} className={className} />;
}

/** 日程（bot 的定期任务周历） */
export function CalendarIcon({ size = 14, className }: IconProps) {
	return <Hi icon={Calendar03Icon} size={size} className={className} />;
}

/** 搜索放大镜 */
export function SearchIcon({ size = 13, className }: IconProps) {
	return <Hi icon={Search01Icon} size={size} className={className} />;
}

/** 撤销/取回（回卷箭头，描边镂空） */
export function UndoIcon({ size = 14, className }: IconProps) {
	return <Hi icon={Undo02Icon} size={size} className={className} />;
}

/** 停止（方块） */
export function StopIcon({ size = 10, className }: IconProps) {
	return (
		<svg
			className={className}
			width={size}
			height={size}
			viewBox="0 0 10 10"
			fill="currentColor"
			aria-hidden="true"
		>
			<rect x="0" y="0" width="10" height="10" rx="1.5" />
		</svg>
	);
}

/** 下拉箭头 */
export function ChevronDownIcon({ size = 10, className }: IconProps) {
	return <Hi icon={ArrowDown01Icon} size={size} className={className} />;
}

/** 展开箭头（来自 assets/icons/expand.svg）：默认朝右，展开时 rotate-90 朝下 */
export function ExpandArrowIcon({ size = 10, className }: IconProps) {
	return <Hi icon={ArrowRight01Icon} size={size} className={className} />;
}

/** 勾选 */
export function CheckIcon({ size = 12, className }: IconProps) {
	return <Hi icon={Tick02Icon} size={size} className={className} />;
}

/** 刷新（循环箭头，设置页联网刷新模型目录） */
export function RefreshIcon({ size = 13, className }: IconProps) {
	return <Hi icon={Refresh01Icon} size={size} className={className} />;
}

/** 分叉（assistant 消息操作行，外部下载 fork.svg，1024 实心填充） */
export function ForkIcon({ size = 16, className }: IconProps) {
	return <Hi icon={GitForkIcon} size={size} className={className} />;
}

/** 右侧面板开关（lucide panel-right 风格）：顶栏 ⇥ 按钮与面板头共用 */
export function PanelRightIcon({ size = 14, className }: IconProps) {
	return <Hi icon={LayoutRightIcon} size={size} className={className} />;
}

/** 侧栏收起 / 展开 glyph */
export function PanelLeftIcon({ size = 14, className }: IconProps) {
	return <Hi icon={LayoutLeftIcon} size={size} className={className} />;
}

/** 知识库与记忆线性图标（与文献阅读书本图标区分，收起图标轨状态也清晰可辨） */
export function KnowledgeNavIcon({ size = 16, className }: IconProps) {
	return <Hi icon={Brain02Icon} size={size} className={className} />;
}

/** 文献精读线性图标（与侧栏线性图标族统一） */
export function BookOpenLinearIcon({ size = 16, className }: IconProps) {
	return <Hi icon={BookOpen01Icon} size={size} className={className} />;
}

/** 主机/算力服务器线性图标 */
export function HostServerIcon({ size = 16, className }: IconProps) {
	return <Hi icon={CloudServerIcon} size={size} className={className} />;
}

/** 文件 / 图片 / 文件夹（右侧栏工作目录与上下文里的文件格） */
export function FileIcon({ size = 14, className }: IconProps) {
	return <Hi icon={File01Icon} size={size} className={className} />;
}
export function FolderIcon({ size = 14, className }: IconProps) {
	return <Hi icon={Folder01Icon} size={size} className={className} />;
}
export function ImageFileIcon({ size = 14, className }: IconProps) {
	return <Hi icon={Image01Icon} size={size} className={className} />;
}

/** 提前引导 / 下一步插入（待发送队列） */
export function SteerUpIcon({ size = 14, className }: IconProps) {
	return <Hi icon={ArrowUp02Icon} size={size} className={className} />;
}

/** 撤回引导 / 退回待发队列（待发送队列） */
export function QueueDownIcon({ size = 14, className }: IconProps) {
	return <Hi icon={ArrowDown02Icon} size={size} className={className} />;
}

/** 删除（待发送队列移除条目） */
export function TrashIcon({ size = 14, className }: IconProps) {
	return <Hi icon={Delete02Icon} size={size} className={className} />;
}

export { InboxIcon, PhoneIcon } from "./mobile-icons";
