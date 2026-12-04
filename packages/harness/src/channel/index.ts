export {
	channelConfigFile,
	clearChannelWatchEnabledCache,
	readChannelWatchEnabled,
	writeChannelWatchEnabled,
} from "./config.ts";
export {
	buildWakeMessage,
	type ChannelExtensionOptions,
	registerChannelExtension,
} from "./extension.ts";
export {
	contentHash,
	type DeliverDecision,
	LoopGuard,
	type LoopGuardOptions,
	PINGPONG_MAX_WAKES,
	PINGPONG_WINDOW_MS,
	SELF_WRITE_WINDOW_MS,
} from "./guard.ts";
export {
	AGENT_WORK_REL,
	agentWorkRoot,
	channelRoot,
	defaultChannelRoot,
	ensureAgentWorkInit,
	ensureChannelRoot,
	GITIGNORE_LINE,
	type GitignoreOutcome,
	type InitResult,
	planRoot,
	specRoot,
	topicDir,
	validateTopic,
} from "./init.ts";
export { appendPost, formatPostEntry, MESSAGES_FILE, type PostInput } from "./post.ts";
export {
	buildSubsPayload,
	restoreSubscriptions,
	SUBSCRIPTION_CUSTOM_TYPE,
	type SubsPayload,
} from "./subscriptions.ts";
export {
	type ChannelToolDeps,
	makeChannelTools,
	postParams,
	type SubscribeOutcome,
	subscribeParams,
	unsubscribeParams,
} from "./tools.ts";
export {
	type ChannelWatchEvent,
	ChannelWatcher,
	type ChannelWatcherOptions,
	parseWatchFilename,
	type WatcherMode,
} from "./watcher.ts";
