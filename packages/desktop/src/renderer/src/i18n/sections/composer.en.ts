import type { zhComposer } from "./composer.zh";

export const enComposer: typeof zhComposer = {
	config: {
		model: "Model",
		effort: "Effort",
		permission: "Permissions",
		runConfig: "Run config",
		modelHint: "Model used by this session",
		effortHint: "Reasoning depth; higher is slower and costlier",
		permissionHint: "When tool calls need your confirmation",
	},
	placeholder:
		"Describe your task — / for commands or skills, @ to reference files, tasks, software and databases",
	placeholderQueued: "Queue a message — sent when the current task finishes",
	placeholderCompacting: "Compacting context…",
	placeholderReadOnly: "Subagent transcript is read-only — continue in the parent session",
	compacting: "Compacting context — send when it finishes",
	stop: "Stop",
	send: "Send",
	modelDefault: "Select model",
	noModelSelected: "No model selected",
	noModelPopoverTitle: "No models configured yet",
	noModelPopoverBody:
		"No model service is available right now. Configure a provider or sign in from Settings.",
	goToSettings: "Configure",
	modelGroupHint: "Model · thinking depth",
	slashBuiltin: {
		compact: "Compress session context",
		name: "Set session display name",
		export: "Export session (.html/.jsonl)",
		settings: "Open settings",
	},
	noModelHint: "No model is configured. Open Settings to add a model service, then send.",
	imageUnsupported:
		"The current model doesn't support image input — remove the image or switch to a multimodal model",
	removeImage: "Remove image",
	removeAttachment: "Remove reference",
	previewImage: "View image",
	queueTitle: "Queued",
	queueRestore: "Take back to editor",
	queueFull: "A message is already queued — take it back first",
	removeQuote: "Remove quote",
	permissionMode: "Permission mode",
	permissionFullAccess: "Full access",
	permissionFullAccessTitle: "Full access",
	permissionFullAccessDesc:
		"Nothing is blocked; high-risk command runs are written to an audit log — current session only",
	permissionAuto: "Default",
	permissionAutoTitle: "Default (recommended)",
	permissionAutoDesc:
		"Asks by your rules. Ordinary edits inside the project run automatically (turn off in Settings → Permissions); sensitive files, writes outside the project, deletions and publishing still need confirmation.",
	permissionGateOff: "The built-in permission checks are disabled in permissions.json",
	dispatch: "Dispatch",
	subagentTaskPlaceholder: "Task for {agent}: goal, scope, where to put the output…",
	subagentChipTitle: "Dispatch to subagent {agent} (Esc to undo)",
	removeSubagent: "Remove subagent",
	dropRegion: "File drop area",
	subagentTaskRequired: "Write the task you want {agent} to do",
	subagentNoImages:
		"Subagent dispatch cannot carry images: remove them, or drop the @ chip to send to the main model",
	subagentNoSession: "Send a message to create the session first, then dispatch subagents with @",
	subagentDispatched:
		"Dispatched {agent}; its result will land in this session (track it in the Subagents tab)",
};
