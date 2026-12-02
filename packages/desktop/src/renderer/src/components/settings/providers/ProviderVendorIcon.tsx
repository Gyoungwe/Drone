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

/** 主流大模型厂商与自定义 Provider 矢量图标（#26：ChatGPT/OpenAI、Claude/Anthropic、Antigravity/Google、Gemini、DeepSeek、Ollama、vLLM、OpenRouter、xAI、Mistral、Custom）。 */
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

	if (key.includes("openai") || key.includes("chatgpt")) {
		return (
			<IconBox>
				<circle cx="12" cy="12" r="3.2" />
				<path d="M12 3.5a4.5 4.5 0 0 1 4.1 6.3M20.5 12a4.5 4.5 0 0 1-6.3 4.1M12 20.5a4.5 4.5 0 0 1-4.1-6.3M3.5 12a4.5 4.5 0 0 1 6.3-4.1" />
			</IconBox>
		);
	}
	if (key.includes("anthropic") || key.includes("claude")) {
		return (
			<IconBox>
				<path d="M7 18L11.5 6h1L17 18" />
				<path d="M9.2 13.5h5.6" />
			</IconBox>
		);
	}
	if (key.includes("antigravity")) {
		return (
			<IconBox>
				<path d="M12 4l7 15-7-3.5L5 19 12 4z" />
			</IconBox>
		);
	}
	if (key.includes("gemini") || key.includes("google")) {
		return (
			<IconBox>
				<path d="M12 3c1.2 4.8 4.2 7.8 9 9-4.8 1.2-7.8 4.2-9 9-1.2-4.8-4.2-7.8-9-9 4.8-1.2 7.8-4.2 9-9z" />
			</IconBox>
		);
	}
	if (key.includes("deepseek")) {
		return (
			<IconBox>
				<path d="M4 13c2.5-5 7.5-7 13-5 1.5.5 2.5 1.8 3 3.2-2.2.8-4.5.8-6.5.2-1.8 3-4.8 4.8-9.5 4.6" />
				<circle cx="14.5" cy="10" r="1" fill="currentColor" />
			</IconBox>
		);
	}
	if (key.includes("ollama")) {
		return (
			<IconBox>
				<path d="M8 9V5l2 2M16 9V5l-2 2" />
				<rect x="7" y="8" width="10" height="11" rx="5" />
				<circle cx="10.2" cy="12.5" r="0.8" fill="currentColor" />
				<circle cx="13.8" cy="12.5" r="0.8" fill="currentColor" />
			</IconBox>
		);
	}
	if (key.includes("openrouter") || key.includes("vllm") || key.includes("groq")) {
		return (
			<IconBox>
				<circle cx="6" cy="12" r="2.2" />
				<circle cx="18" cy="7" r="2.2" />
				<circle cx="18" cy="17" r="2.2" />
				<path d="M8.2 11.2L15.8 7.8M8.2 12.8l7.6 3.4" />
			</IconBox>
		);
	}
	if (key.includes("xai") || key.includes("grok")) {
		return (
			<IconBox>
				<path d="M6 6l12 12M18 6L6 18" />
			</IconBox>
		);
	}
	if (key.includes("mistral")) {
		return (
			<IconBox>
				<path d="M5 18V6l7 7 7-7v12" />
			</IconBox>
		);
	}
	return (
		<IconBox muted>
			<rect x="4" y="5" width="16" height="14" rx="3" />
			<path d="M9 10l-2 2 2 2M15 10l2 2-2 2M12.5 9.5l-1 5" />
		</IconBox>
	);
}
