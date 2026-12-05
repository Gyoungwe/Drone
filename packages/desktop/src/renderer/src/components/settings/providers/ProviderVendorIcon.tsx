import type { ReactNode } from "react";

function IconBox({ children, muted = false }: { children: ReactNode; muted?: boolean }) {
	return (
		<span
			className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-canvas ${muted ? "text-ink-2" : "text-ink"}`}
			aria-hidden="true"
		>
			<svg
				viewBox="0 0 24 24"
				width="16"
				height="16"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.7"
				strokeLinecap="round"
				strokeLinejoin="round"
				aria-hidden="true"
			>
				{children}
			</svg>
		</span>
	);
}

const VENDOR_GLYPHS: ReadonlyArray<{ match: readonly string[]; render: () => ReactNode }> = [
	{
		match: ["copilot"],
		render: () => (
			<>
				<rect x="4" y="8" width="16" height="9" rx="4.5" />
				<circle cx="9.5" cy="12.5" r="1.2" fill="currentColor" />
				<circle cx="14.5" cy="12.5" r="1.2" fill="currentColor" />
				<path d="M9 8V6.5a3 3 0 0 1 6 0V8" />
			</>
		),
	},
	{
		match: ["openai", "chatgpt", "codex"],
		render: () => (
			<>
				<circle cx="12" cy="12" r="3.2" />
				<path d="M12 3.5a4.5 4.5 0 0 1 4.1 6.3M20.5 12a4.5 4.5 0 0 1-6.3 4.1M12 20.5a4.5 4.5 0 0 1-4.1-6.3M3.5 12a4.5 4.5 0 0 1 6.3-4.1" />
			</>
		),
	},
	{
		match: ["anthropic", "claude"],
		render: () => (
			<>
				<path d="M7 18L11.5 6h1L17 18" />
				<path d="M9.2 13.5h5.6" />
			</>
		),
	},
	{
		match: ["antigravity"],
		render: () => <path d="M12 4l7 15-7-3.5L5 19 12 4z" />,
	},
	{
		match: ["vertex"],
		render: () => (
			<>
				<polygon points="12,3.5 19.5,7.8 19.5,16.2 12,20.5 4.5,16.2 4.5,7.8" />
				<path d="M12 12l7.5-4.2M12 12v8.5M12 12L4.5 7.8" />
			</>
		),
	},
	{
		match: ["bedrock", "amazon"],
		render: () => (
			<>
				<path d="M4 16l8 4 8-4" />
				<path d="M4 12l8 4 8-4" />
				<polygon points="12,4 20,8 12,12 4,8" />
			</>
		),
	},
	{
		match: ["gemini", "google"],
		render: () => (
			<path d="M12 3c1.2 4.8 4.2 7.8 9 9-4.8 1.2-7.8 4.2-9 9-1.2-4.8-4.2-7.8-9-9 4.8-1.2 7.8-4.2 9-9z" />
		),
	},
	{
		match: ["kimi", "moonshot"],
		render: () => (
			<>
				<path d="M16.5 15.8A6.8 6.8 0 0 1 8.2 7.5a6.8 6.8 0 1 0 8.3 8.3z" />
				<circle cx="16.5" cy="7.5" r="1.2" fill="currentColor" />
			</>
		),
	},
	{
		match: ["meta", "llama"],
		render: () => (
			<path d="M7.5 16c-2 0-3.5-1.6-3.5-4s1.5-4 3.5-4c2.4 0 3.7 3 4.5 4 .8 1 2.1 4 4.5 4 2 0 3.5-1.6 3.5-4s-1.5-4-3.5-4c-2.4 0-3.7 3-4.5 4-.8 1-2.1 4-4.5 4z" />
		),
	},
	{
		match: ["radius"],
		render: () => (
			<>
				<circle cx="12" cy="12" r="7.5" />
				<circle cx="12" cy="12" r="2.2" />
				<path d="M13.6 10.4L17.3 6.7" />
			</>
		),
	},
	{
		match: ["deepseek"],
		render: () => (
			<>
				<path d="M4 13c2.5-5 7.5-7 13-5 1.5.5 2.5 1.8 3 3.2-2.2.8-4.5.8-6.5.2-1.8 3-4.8 4.8-9.5 4.6" />
				<circle cx="14.5" cy="10" r="1" fill="currentColor" />
			</>
		),
	},
	{
		match: ["ollama"],
		render: () => (
			<>
				<path d="M8 9V5l2 2M16 9V5l-2 2" />
				<rect x="7" y="8" width="10" height="11" rx="5" />
				<circle cx="10.2" cy="12.5" r="0.8" fill="currentColor" />
				<circle cx="13.8" cy="12.5" r="0.8" fill="currentColor" />
			</>
		),
	},
	{
		match: ["openrouter", "vllm", "groq"],
		render: () => (
			<>
				<circle cx="6" cy="12" r="2.2" />
				<circle cx="18" cy="7" r="2.2" />
				<circle cx="18" cy="17" r="2.2" />
				<path d="M8.2 11.2L15.8 7.8M8.2 12.8l7.6 3.4" />
			</>
		),
	},
	{
		match: ["xai", "grok"],
		render: () => <path d="M6 6l12 12M18 6L6 18" />,
	},
	{
		match: ["mistral"],
		render: () => <path d="M5 18V6l7 7 7-7v12" />,
	},
];

/** 主流大模型厂商与自定义 Provider 矢量图标（OpenAI/Codex、Claude、Antigravity、GitHub Copilot、Vertex、Bedrock、Gemini、DeepSeek、Ollama、OpenRouter、Kimi、Meta、xAI、Radius、Mistral、Custom）。 */
export function ProviderVendorIcon({
	providerId,
	name,
	baseUrl,
}: {
	providerId: string;
	name?: string;
	baseUrl?: string;
}) {
	const key = `${providerId} ${name ?? ""} ${baseUrl ?? ""}`.toLowerCase();
	const found = VENDOR_GLYPHS.find((entry) => entry.match.some((token) => key.includes(token)));
	if (found) return <IconBox>{found.render()}</IconBox>;
	return (
		<IconBox muted>
			<rect x="4" y="5" width="16" height="14" rx="3" />
			<path d="M9 10l-2 2 2 2M15 10l2 2-2 2M12.5 9.5l-1 5" />
		</IconBox>
	);
}
