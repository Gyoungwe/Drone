/**
 * V2 统一 12 共享原语桶文件（全绿收口入口）：
 * 1. EditorialModal / EditorialSheet
 * 2. V2Button
 * 3. Segmented
 * 4. UnderlineTabs
 * 5. Switch
 * 6. Select
 * 7. StatusChip
 * 8. FilterPillGroup
 * 9. ActionChip
 * 10. MetaTag & CountBadge
 * 11. PopoverCard & ContextMenu
 * 12. Fold & InlineBanner
 */

export {
	type ContextMenuGroups,
	type ContextMenuItem,
	ContextMenuView,
	ContextMenuView as ContextMenu,
	contextMenuHandler,
	useContextMenuStore,
} from "../../components/ui/ContextMenu";
export {
	EditorialModal,
	type EditorialModalAction,
	type EditorialModalProps,
	type ModalActionVariant,
	type ModalSize,
	type ModalTone,
} from "../../components/ui/EditorialModal";
export { EditorialSheet, type EditorialSheetProps } from "../../components/ui/EditorialSheet";
export { Switch } from "../../components/ui/Switch";
export {
	type ChipTone,
	Segmented,
	type SegmentedOption,
	Select,
	type SelectOption,
	StatusChip,
} from "../settings/parts";
export { ActionChip, type ActionChipProps } from "./ActionChip";
export {
	FilterPillGroup,
	type FilterPillGroupProps,
	type FilterPillItem,
} from "./FilterPillGroup";
export { Fold, type FoldProps } from "./Fold";
export { InlineBanner, type InlineBannerProps, type InlineBannerTone } from "./InlineBanner";
export {
	CountBadge,
	type CountBadgeProps,
	type CountBadgeTone,
	MetaTag,
	type MetaTagProps,
	type MetaTagTone,
} from "./MetaTag";
export { PopoverCard, type PopoverCardProps, type PopoverPlacement } from "./PopoverCard";
export {
	type UnderlineTabItem,
	UnderlineTabs,
	type UnderlineTabsProps,
} from "./UnderlineTabs";
export {
	V2Button,
	type V2ButtonProps,
	type V2ButtonSize,
	type V2ButtonVariant,
} from "./V2Button";
