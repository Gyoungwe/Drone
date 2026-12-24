export interface ProviderAuthInfo {
	readonly provider: string;
	readonly label: string;
	readonly authKind: "oauth" | "api-key";
	readonly connected: boolean;
	readonly accountHint?: string;
}

export interface AuthLoginUrlEvent {
	readonly type: "auth_url";
	readonly provider: string;
	readonly loginId: string;
	readonly url: string;
	readonly manualCallbackSupported: boolean;
	readonly mode: "loopback" | "manual";
	readonly instructions?: string;
}

export interface AuthLoginPromptOption {
	readonly id: string;
	readonly label: string;
	readonly description?: string;
}

export interface AuthLoginPromptEvent {
	readonly type: "auth_prompt";
	readonly provider: string;
	readonly loginId: string;
	readonly promptId: string;
	readonly message: string;
	readonly placeholder?: string;
	readonly inputKind?: "text" | "secret" | "select";
	readonly options?: readonly AuthLoginPromptOption[];
}

export interface AuthLoginPromptClearedEvent {
	readonly type: "auth_prompt_cleared";
	readonly provider: string;
	readonly loginId: string;
	readonly promptId: string;
}

export interface AuthLoginDeviceCodeEvent {
	readonly type: "auth_device_code";
	readonly provider: string;
	readonly loginId: string;
	readonly verificationUri: string;
	readonly userCode: string;
}

export interface AuthLoginProgressEvent {
	readonly type: "auth_progress";
	readonly provider: string;
	readonly loginId: string;
	readonly message: string;
}

export type AuthLoginEvent =
	| AuthLoginUrlEvent
	| AuthLoginPromptEvent
	| AuthLoginPromptClearedEvent
	| AuthLoginDeviceCodeEvent
	| AuthLoginProgressEvent;

export interface AuthorizeProviderOptions {
	readonly manualCallback?: boolean;
	readonly openBrowser?: boolean;
}

export interface RespondAuthPromptInput {
	readonly provider?: string;
	readonly loginId?: string;
	readonly promptId?: string;
	readonly value: string;
}

export interface RespondAuthPromptResult {
	readonly ok: true;
	readonly via: "prompt" | "loopback";
}

export interface CancelAuthorizeResult {
	readonly ok: true;
	readonly cancelled: boolean;
}

export interface NshAuthRpcMethods {
	"settings.authorizeProvider": (
		provider: string,
		kind?: "oauth" | "api-key",
		options?: AuthorizeProviderOptions,
	) => Promise<ProviderAuthInfo>;
	"settings.respondAuthPrompt": (
		input: RespondAuthPromptInput | string,
		value?: string,
	) => Promise<RespondAuthPromptResult>;
	"settings.cancelAuthorize": (provider?: string) => Promise<CancelAuthorizeResult>;
}
