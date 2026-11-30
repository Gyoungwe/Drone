import type { ReactNode } from "react";

/** 五种形象的标识（定义文件里的 `avatar` 字段取这些值）。 */
export const BOT_AVATAR_KINDS = ["bee", "dragonfly", "ant", "beetle", "mantis"] as const;
export type BotAvatarKind = (typeof BOT_AVATAR_KINDS)[number];

/** 每个形象实例自己的滤镜与裁切 id（同页多次出现也不重名）。 */
export interface InsectIds {
	soft: string;
	clip: string;
}

const url = (id: string) => `url(#${id})`;

/** 浅色主题沿用源文件的底色；暗色主题换成同色相的深底，不出现浅色方块。 */
export const INSECT_BACKGROUND: Record<BotAvatarKind, { light: string; dark: string }> = {
	bee: { light: "#FFF1CC", dark: "#3A3018" },
	dragonfly: { light: "#DDF3FB", dark: "#16323D" },
	ant: { light: "#F8E6DD", dark: "#3A231B" },
	beetle: { light: "#E9E4F7", dark: "#272140" },
	mantis: { light: "#DDF3E6", dark: "#173426" },
};

/**
 * 五个矢量形象（源文件：界面定稿 `drone-bot-mode.ui-assets/*.svg`，128 单位画布），去掉了满幅底色
 * （由 BotAvatar 按主题画）和各自的 `soft` 滤镜定义（由 BotAvatar 按实例生成唯一 id）。
 */
export const INSECT_ART: Record<BotAvatarKind, (ids: InsectIds) => ReactNode> = {
	bee: (ids) => (
		<>
			<g stroke="#7A5516" strokeWidth="5" strokeLinejoin="round" strokeLinecap="round">
				<ellipse
					cx="22"
					cy="60"
					rx="24"
					ry="14"
					transform="rotate(-28 22 60)"
					fill="#E3F2FA"
					stroke="#6F93A8"
					strokeWidth="4"
				/>
				<ellipse
					cx="106"
					cy="60"
					rx="24"
					ry="14"
					transform="rotate(28 106 60)"
					fill="#E3F2FA"
					stroke="#6F93A8"
					strokeWidth="4"
				/>
				<path d="M30 134 C24 104 40 86 64 86 C88 86 104 104 98 134 Z" fill="#F4B942" />
				<path
					d="M33 108 C52 100 76 100 95 108 L96 119 C76 111 52 111 32 119 Z"
					fill="#3B3348"
					stroke="none"
				/>
				<path d="M48 26 C45 10 36 4 28 9" fill="none" />
				<circle cx="27" cy="10" r="4.5" fill="#3B3348" stroke="none" />
				<path d="M80 26 C83 10 92 4 100 9" fill="none" />
				<circle cx="101" cy="10" r="4.5" fill="#3B3348" stroke="none" />
				<ellipse cx="64" cy="54" rx="37" ry="34" fill="#F4B942" />
			</g>
			<clipPath id={ids.clip}>
				<ellipse cx="64" cy="54" rx="35" ry="32" />
			</clipPath>
			<g clipPath={url(ids.clip)}>
				<ellipse cx="78" cy="84" rx="34" ry="16" fill="#7A5516" opacity="0.22" filter={url(ids.soft)} />
				<ellipse cx="46" cy="28" rx="18" ry="9" fill="#fff" opacity="0.35" filter={url(ids.soft)} />
			</g>
			<ellipse cx="64" cy="61" rx="27" ry="22" fill="#FFF6DC" />
			<path
				d="M43 47 L57 50 M85 47 L71 50"
				stroke="#3B3348"
				strokeWidth="3.4"
				strokeLinecap="round"
				fill="none"
			/>
			<ellipse cx="52" cy="59" rx="4.6" ry="6" fill="#3B3348" />
			<circle cx="53.6" cy="56.4" r="1.7" fill="#fff" />
			<ellipse cx="76" cy="59" rx="4.6" ry="6" fill="#3B3348" />
			<circle cx="77.6" cy="56.4" r="1.7" fill="#fff" />
			<path
				d="M55 69 Q64 80 73 69 Z"
				fill="#8A3B2E"
				stroke="#3B3348"
				strokeWidth="2.6"
				strokeLinejoin="round"
			/>
		</>
	),
	dragonfly: (_ids) => (
		<>
			<g stroke="#1E5570" strokeWidth="5" strokeLinejoin="round" strokeLinecap="round">
				<g fill="#F1FAFE" stroke="#5C91AB" strokeWidth="3.6">
					<ellipse cx="14" cy="76" rx="32" ry="7.5" transform="rotate(-12 14 76)" />
					<ellipse cx="114" cy="76" rx="32" ry="7.5" transform="rotate(12 114 76)" />
					<ellipse cx="16" cy="94" rx="27" ry="6.5" transform="rotate(12 16 94)" />
					<ellipse cx="112" cy="94" rx="27" ry="6.5" transform="rotate(-12 112 94)" />
				</g>
				<rect x="55" y="80" width="18" height="60" rx="9" fill="#4FB3D9" />
				<path d="M56 102 H72 M56 116 H72" strokeWidth="3.4" fill="none" />
				<ellipse cx="64" cy="64" rx="30" ry="25" fill="#4FB3D9" />
				<circle cx="42" cy="44" r="23" fill="#E6FAF6" />
				<circle cx="86" cy="44" r="23" fill="#E6FAF6" />
			</g>
			<circle cx="42" cy="44" r="15" fill="#9FE0D4" opacity="0.7" />
			<circle cx="86" cy="44" r="15" fill="#9FE0D4" opacity="0.7" />
			<ellipse cx="48" cy="47" rx="6" ry="8" fill="#17384A" />
			<circle cx="50" cy="43.4" r="2.2" fill="#fff" />
			<ellipse cx="92" cy="47" rx="6" ry="8" fill="#17384A" />
			<circle cx="94" cy="43.4" r="2.2" fill="#fff" />
			<path
				d="M21 35 L61 40 M67 40 L107 35"
				stroke="#1E5570"
				strokeWidth="5"
				strokeLinecap="round"
				fill="none"
			/>
			<path d="M58 77 L70 75" stroke="#17384A" strokeWidth="3" strokeLinecap="round" />
		</>
	),
	ant: (ids) => (
		<>
			<g stroke="#5E2E22" strokeWidth="5" strokeLinejoin="round" strokeLinecap="round">
				<path
					d="M72 44 C74 14 100 2 124 8 C124 34 106 52 80 50 Z"
					fill="#9AD7A6"
					stroke="#3F7A52"
					strokeWidth="4.4"
				/>
				<path d="M80 46 C92 34 106 22 120 12" fill="none" stroke="#3F7A52" strokeWidth="3" />
				<ellipse cx="62" cy="126" rx="27" ry="22" fill="#C0694B" />
				<path d="M44 42 L32 20 L14 24" fill="none" />
				<ellipse cx="50" cy="96" rx="5.5" ry="8" transform="rotate(18 50 96)" fill="#C0694B" />
				<ellipse cx="74" cy="96" rx="5.5" ry="8" transform="rotate(-18 74 96)" fill="#C0694B" />
				<ellipse cx="62" cy="66" rx="37" ry="32" fill="#C0694B" />
			</g>
			<clipPath id={ids.clip}>
				<ellipse cx="62" cy="66" rx="35" ry="30" />
			</clipPath>
			<g clipPath={url(ids.clip)}>
				<ellipse cx="76" cy="94" rx="34" ry="15" fill="#5E2E22" opacity="0.22" filter={url(ids.soft)} />
				<ellipse cx="44" cy="42" rx="18" ry="9" fill="#fff" opacity="0.3" filter={url(ids.soft)} />
			</g>
			<ellipse cx="62" cy="72" rx="26" ry="20" fill="#FFF3E2" />
			<ellipse cx="50" cy="69" rx="4.4" ry="5.6" fill="#402019" />
			<circle cx="51.5" cy="66.6" r="1.6" fill="#fff" />
			<ellipse cx="74" cy="69" rx="4.4" ry="5.6" fill="#402019" />
			<circle cx="75.5" cy="66.6" r="1.6" fill="#fff" />
			<path d="M44 60 H56 M68 60 H80" stroke="#402019" strokeWidth="3" strokeLinecap="round" />
			<path d="M56 80 Q62 85 68 80" stroke="#402019" strokeWidth="2.8" strokeLinecap="round" fill="none" />
		</>
	),
	beetle: (ids) => (
		<>
			<g stroke="#2A2147" strokeWidth="5" strokeLinejoin="round" strokeLinecap="round">
				<path d="M8 134 C8 100 34 86 64 86 C94 86 120 100 120 134 Z" fill="#5E4FA2" />
				<path d="M64 88 V130" strokeWidth="3.6" fill="none" />
				<path
					d="M55 46 C55 30 52 20 42 11 L52 3 C58 9 61 14 64 20 C67 14 70 9 76 3 L86 11 C76 20 73 30 73 46 Z"
					fill="#5E4FA2"
				/>
				<ellipse cx="64" cy="68" rx="32" ry="27" fill="#5E4FA2" />
			</g>
			<clipPath id={ids.clip}>
				<ellipse cx="64" cy="68" rx="30" ry="25" />
			</clipPath>
			<g clipPath={url(ids.clip)}>
				<ellipse cx="76" cy="92" rx="30" ry="13" fill="#2A2147" opacity="0.28" filter={url(ids.soft)} />
				<ellipse cx="48" cy="48" rx="16" ry="8" fill="#fff" opacity="0.28" filter={url(ids.soft)} />
			</g>
			<path
				d="M60 12 C61 20 61 30 60 40"
				stroke="#fff"
				strokeWidth="2.4"
				strokeLinecap="round"
				opacity="0.45"
				fill="none"
			/>
			<ellipse cx="64" cy="73" rx="23" ry="17" fill="#F2ECFF" />
			<path
				d="M44 60 L59 67 M84 60 L69 67"
				stroke="#2A2147"
				strokeWidth="4.2"
				strokeLinecap="round"
				fill="none"
			/>
			<ellipse cx="53" cy="72" rx="4.2" ry="5" fill="#2A2147" />
			<circle cx="54.4" cy="70" r="1.5" fill="#fff" />
			<ellipse cx="75" cy="72" rx="4.2" ry="5" fill="#2A2147" />
			<circle cx="76.4" cy="70" r="1.5" fill="#fff" />
			<path
				d="M56 80 H72 L69 87 H59 Z"
				fill="#8A3B4E"
				stroke="#2A2147"
				strokeWidth="2.6"
				strokeLinejoin="round"
			/>
			<path d="M60 80 L62 83.5 L64 80" fill="#fff" stroke="none" />
		</>
	),
	mantis: (ids) => (
		<>
			<g stroke="#1F5A45" strokeWidth="5" strokeLinejoin="round" strokeLinecap="round">
				<path d="M50 22 C44 8 30 2 14 7" fill="none" strokeWidth="3.6" />
				<path d="M78 22 C84 8 98 2 114 7" fill="none" strokeWidth="3.6" />
				<rect x="53" y="82" width="22" height="56" rx="10" fill="#5DBB91" />
				<path
					d="M22 134 L18 100 C17 90 27 86 33 93 L43 110 L37 113 L42 121 L36 124 L39 134 Z"
					fill="#5DBB91"
				/>
				<path
					d="M106 134 L110 100 C111 90 101 86 95 93 L85 110 L91 113 L86 121 L92 124 L89 134 Z"
					fill="#5DBB91"
				/>
				<path
					d="M20 36 C20 22 34 18 64 18 C94 18 108 22 108 36 C108 54 86 86 64 94 C42 86 20 54 20 36 Z"
					fill="#5DBB91"
				/>
			</g>
			<clipPath id={ids.clip}>
				<path d="M22 36 C22 24 36 20 64 20 C92 20 106 24 106 36 C106 53 85 84 64 92 C43 84 22 53 22 36 Z" />
			</clipPath>
			<g clipPath={url(ids.clip)}>
				<ellipse cx="74" cy="84" rx="30" ry="14" fill="#1F5A45" opacity="0.25" filter={url(ids.soft)} />
				<ellipse cx="50" cy="24" rx="20" ry="7" fill="#fff" opacity="0.3" filter={url(ids.soft)} />
			</g>
			<path d="M40 46 C52 41 76 41 88 46 C85 60 75 76 64 82 C53 76 43 60 40 46 Z" fill="#EAF8EE" />
			<g stroke="#1F5A45" strokeWidth="4" strokeLinejoin="round">
				<ellipse cx="33" cy="37" rx="11" ry="13" transform="rotate(-24 33 37)" fill="#F1FBF3" />
				<ellipse cx="95" cy="37" rx="11" ry="13" transform="rotate(24 95 37)" fill="#F1FBF3" />
			</g>
			<ellipse cx="35" cy="41" rx="4.2" ry="5.2" fill="#143B2E" />
			<circle cx="36.4" cy="39" r="1.5" fill="#fff" />
			<ellipse cx="93" cy="41" rx="4.2" ry="5.2" fill="#143B2E" />
			<circle cx="94.4" cy="39" r="1.5" fill="#fff" />
			<path
				d="M21 33 L45 38 M107 33 L83 38"
				stroke="#1F5A45"
				strokeWidth="5"
				strokeLinecap="round"
				fill="none"
			/>
			<path d="M58 66 L70 63" stroke="#143B2E" strokeWidth="3" strokeLinecap="round" />
		</>
	),
};
