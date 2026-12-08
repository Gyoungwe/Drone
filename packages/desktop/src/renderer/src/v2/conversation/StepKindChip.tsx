import type { ReactNode } from "react";
import { useT } from "../../i18n";
import type { StepKind } from "./process-model";

const svg = (children: ReactNode) => (
	<svg
		width="10"
		height="10"
		viewBox="0 0 24 24"
		fill="none"
		stroke="currentColor"
		strokeWidth="2"
		strokeLinecap="round"
		aria-hidden="true"
	>
		{children}
	</svg>
);

/** 11 类步骤的线描小图标（含 Jev 路由与知识库专属芯片） */
const ICONS: Record<StepKind, () => ReactNode> = {
	jev: () =>
		svg(
			<>
				<circle cx="12" cy="12" r="9" />
				<polygon points="16.2 7.8 14.1 14.1 7.8 16.2 9.9 9.9 16.2 7.8" />
			</>,
		),
	thinking: () =>
		svg(
			<>
				<circle cx="12" cy="12" r="9" />
				<path d="M9.5 9.5a2.5 2.5 0 0 1 4.8.8c0 1.7-2.3 2.1-2.3 3.7" />
				<line x1="12" y1="17.5" x2="12.01" y2="17.5" />
			</>,
		),
	memory: () => svg(<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20" />),
	knowledge: () =>
		svg(
			<>
				<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
				<path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
			</>,
		),
	connector: () =>
		svg(
			<>
				<path d="M12 22v-5" />
				<path d="M9 8V2" />
				<path d="M15 8V2" />
				<path d="M18 8v5a6 6 0 0 1-12 0V8Z" />
			</>,
		),
	mcp: () =>
		svg(
			<>
				<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
				<path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
			</>,
		),
	skill: () =>
		svg(
			<>
				<path d="M12 20V10" />
				<path d="M12 14c-3-1-5-3-5-6 3 0 5 2 5 6Z" />
				<path d="M12 12c3-1 5-3 5-6-3 0-5 2-5 6Z" />
			</>,
		),
	tool: () =>
		svg(
			<>
				<polyline points="4 17 10 11 4 5" />
				<line x1="12" y1="19" x2="20" y2="19" />
			</>,
		),
	plugin: () =>
		svg(
			<>
				<rect x="4" y="4" width="7" height="7" rx="1.5" />
				<rect x="13" y="4" width="7" height="7" rx="1.5" />
				<rect x="4" y="13" width="7" height="7" rx="1.5" />
				<rect x="13" y="13" width="7" height="7" rx="1.5" />
			</>,
		),
	bot: () =>
		svg(
			<>
				<circle cx="7" cy="12" r="3" />
				<circle cx="17" cy="7" r="3" />
				<circle cx="17" cy="17" r="3" />
				<line x1="9.7" y1="10.7" x2="14.3" y2="8.3" />
				<line x1="9.7" y1="13.3" x2="14.3" y2="15.7" />
			</>,
		),
	artifact: () =>
		svg(
			<>
				<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
				<polyline points="14 2 14 8 20 8" />
			</>,
		),
};

/** 步骤种类芯片：18px 高、细边、按种类着色（样式见 conversation.css 的 .v2-kind.is-*） */
export function StepKindChip({ kind, label }: { kind: StepKind; label?: string }) {
	const t = useT();
	return (
		<span className={`v2-kind is-${kind}`}>
			{ICONS[kind]()}
			<span>{label ?? t(`message.v2.kind.${kind}`)}</span>
		</span>
	);
}
