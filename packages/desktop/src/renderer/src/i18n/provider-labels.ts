import type { MessageKey } from "./index";

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

export function providerDisplayName(providerId: string, name: string, t: Translate): string {
	return providerId === "google-ai-ultra" ? t("settings.v2.providers.googleAiUltraName") : name;
}

export function providerLoginLabel(providerId: string, loginLabel: string | undefined, t: Translate): string {
	if (providerId === "google-ai-ultra") return t("settings.v2.providers.googleAiUltraLoginLabel");
	return loginLabel ?? t("settings.v2.providers.oauthHint");
}
