export { classifyToolActivity, SessionActivityTracker } from "./activity-classifier";
export {
	type CliMode,
	type CliOptions,
	parseCliArgs,
	parseCliOptions,
	runNshHostCli,
	runSelfCheck,
	type SelfCheckResult,
} from "./cli";
export {
	createHostPdfRenderer,
	type NshHostDaemon,
	type NshHostDaemonOptions,
	startNshHostDaemon,
} from "./daemon";
export { bridgeBackendEvents, mapSharedComputeJob } from "./events-bridge";
export {
	assertHostIntegrity,
	assertSecureNodeRuntime,
	type HardeningCheckOptions,
	type HostIntegrityOptions,
	type HostIntegrityResult,
	type HostLayout,
	type HostManifest,
	type HostRuntimeMode,
	readHostManifest,
	resolveHostLayout,
	sanitizeErrorMessage,
} from "./hardening";
export {
	ALLOWED_UPDATE_HOSTS,
	assertAllowedUpdateUrl,
	checkForNshUpdate,
	compareSemver,
	DEFAULT_LATEST_RELEASE_URL,
	expectedAssetNameForTarget,
	fetchAllowlistedText,
	type NshUpdateCheckOptions,
	type NshUpdateInfo,
	parseSha256Sums,
	type Sha256VerificationResult,
	verifyArtifactSha256,
} from "./nsh-updater";
export {
	type ClientToHostFrame,
	DEFAULT_HELLO_TIMEOUT_MS,
	type ErrorFrame,
	EVENT_BUFFER_CAPACITY,
	type EventFrame,
	EventRingBuffer,
	encodeFrame,
	type HelloFrame,
	type HostCallFrame,
	type HostCallResultFrame,
	type HostToClientFrame,
	type InvokeFrame,
	MAX_FRAME_BYTES,
	NdjsonFrameDecoder,
	PROTOCOL_VERSION,
	parseClientFrame,
	type ResultFrame,
	type WelcomeFrame,
	type WireFrame,
} from "./protocol";
export { createNshRouter, type NshRouter } from "./router";
export { NshPipeServer, type NshPipeServerOptions } from "./transport";
export * from "./types";
