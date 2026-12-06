/**
 * Representative JSON Schema definitions for the 17 resident main-session tools, matching the
 * actual parameter surface sent to the model on turn 1 (Pi 1.8 built-ins + drone-harness/pi-bots/pi-core/pi-lab-tools).
 */

interface ToolSchemaSpec {
	readonly description: string;
	readonly parameters: Record<string, unknown>;
}

const RESIDENT_TOOL_SCHEMAS: Readonly<Record<string, ToolSchemaSpec>> = {
	read: {
		description:
			"Read the contents of a file (text or image). Supports line offsets and limits; output is truncated to 2000 lines or 50KB.",
		parameters: {
			type: "object",
			required: ["path"],
			properties: {
				path: { type: "string", description: "Path to the file to read (relative or absolute)." },
				offset: { type: "number", description: "1-indexed line number to start reading from." },
				limit: { type: "number", description: "Maximum number of lines to read." },
			},
		},
	},
	bash: {
		description:
			"Execute a bash command in the current working directory. Returns stdout and stderr; truncated to last 2000 lines or 50KB.",
		parameters: {
			type: "object",
			required: ["command"],
			properties: {
				command: { type: "string", description: "Shell command to execute." },
				timeout: { type: "number", description: "Optional timeout in seconds before aborting." },
			},
		},
	},
	edit: {
		description:
			"Edit a file by replacing exact text segments. oldText must match uniquely including whitespace; supports multi-edit batches.",
		parameters: {
			type: "object",
			required: ["path", "edits"],
			properties: {
				path: { type: "string", description: "Path to the file to modify." },
				edits: {
					type: "array",
					description: "Ordered list of exact text replacements.",
					items: {
						type: "object",
						required: ["oldText", "newText"],
						properties: {
							oldText: { type: "string", description: "Exact existing text to replace." },
							newText: { type: "string", description: "Replacement text." },
						},
					},
				},
			},
		},
	},
	write: {
		description:
			"Write content to a file, creating parent directories if needed and overwriting existing content.",
		parameters: {
			type: "object",
			required: ["path", "content"],
			properties: {
				path: { type: "string", description: "Destination file path." },
				content: { type: "string", description: "Full UTF-8 file content to write." },
			},
		},
	},
	grep: {
		description:
			"Search file contents for a regex or literal pattern using ripgrep. Respects .gitignore and returns matching lines with file paths.",
		parameters: {
			type: "object",
			required: ["pattern"],
			properties: {
				pattern: { type: "string", description: "Regex or literal search pattern." },
				path: { type: "string", description: "Directory or file to search (defaults to cwd)." },
				glob: { type: "string", description: "Glob filter for filenames (e.g. '*.ts')." },
				ignoreCase: { type: "boolean", description: "Case-insensitive search." },
				literal: { type: "boolean", description: "Treat pattern as a literal string." },
				context: { type: "number", description: "Lines of context before and after each match." },
				limit: { type: "number", description: "Maximum number of matches to return." },
			},
		},
	},
	find: {
		description: "Search for files by glob pattern in a directory, respecting .gitignore rules.",
		parameters: {
			type: "object",
			required: ["pattern"],
			properties: {
				pattern: { type: "string", description: "Glob pattern to match files (e.g. '**/*.md')." },
				path: { type: "string", description: "Base directory to search." },
				limit: { type: "number", description: "Maximum number of paths to return." },
			},
		},
	},
	ls: {
		description: "List directory entries alphabetically including dotfiles, with '/' suffix on directories.",
		parameters: {
			type: "object",
			properties: {
				path: { type: "string", description: "Directory to list (defaults to cwd)." },
				limit: { type: "number", description: "Maximum number of entries to return." },
			},
		},
	},
	subagent: {
		description:
			"Delegate a focused task to a specialist bot (literature, knowledge, analysis, review) with optional playbook and isolated child session.",
		parameters: {
			type: "object",
			required: ["bot", "task"],
			properties: {
				bot: { type: "string", description: "Target specialist bot id from bot_roster." },
				task: { type: "string", description: "Self-contained task instructions and expected outputs." },
				playbook: { type: "string", description: "Optional playbook skill name for the bot." },
				background: { type: "boolean", description: "Run asynchronously and notify on completion." },
				contextFiles: {
					type: "array",
					items: { type: "string" },
					description: "Relevant workspace files to point the specialist bot to.",
				},
			},
		},
	},
	ask_user: {
		description:
			"Prompt the user with structured clarifying questions or a decision card (e.g. study plan freeze, candidate adoption).",
		parameters: {
			type: "object",
			required: ["questions"],
			properties: {
				title: { type: "string", description: "Short card title." },
				questions: {
					type: "array",
					items: {
						type: "object",
						required: ["id", "prompt"],
						properties: {
							id: { type: "string" },
							prompt: { type: "string" },
							options: { type: "array", items: { type: "string" } },
							multiSelect: { type: "boolean" },
						},
					},
				},
			},
		},
	},
	deliver_files: {
		description:
			"Present verified deliverables to the user. Analysis outputs require a signed review-bot handoff_report pass and preflight checks.",
		parameters: {
			type: "object",
			required: ["files"],
			properties: {
				files: {
					type: "array",
					items: {
						type: "object",
						required: ["path", "title"],
						properties: {
							path: { type: "string", description: "Workspace-relative path to deliverable." },
							title: { type: "string", description: "Human-readable deliverable title." },
							description: { type: "string", description: "Brief summary of contents and checks." },
						},
					},
				},
				summary: { type: "string", description: "Overall delivery summary." },
			},
		},
	},
	capability_load: {
		description:
			"Unlock at most Top 2-3 matching skills (hard cap 3) by task query and/or domain from capability-directory, activate domain tools, or unload/reset completed-stage skills.",
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", description: "Task description for BM25 Top-3 skill matching." },
				domain: { type: "string", description: "Single domain id from capability-directory." },
				domains: { type: "array", items: { type: "string" }, description: "Domain ids to expand." },
				unload: { type: "array", items: { type: "string" }, description: "Skill names to unload." },
				reset: { type: "boolean", description: "Clear all dynamically unlocked skills." },
			},
		},
	},
	tool_search: {
		description:
			"Search deferred and MCP tools registered in the current session by keyword and activate matching tools for subsequent turns.",
		parameters: {
			type: "object",
			required: ["query"],
			properties: {
				query: { type: "string", description: "Keyword or exact tool name query." },
				limit: { type: "number", description: "Maximum number of matching tools to activate." },
			},
		},
	},
	codemode: {
		description:
			"Execute a JavaScript orchestration snippet against codemode-exposed MCP and batch tools in a sandboxed runtime without bloating context.",
		parameters: {
			type: "object",
			required: ["code"],
			properties: {
				code: { type: "string", description: "Async JavaScript body calling exposed tool bindings." },
				timeoutMs: { type: "number", description: "Execution timeout in milliseconds." },
			},
		},
	},
	todo: {
		description:
			"Maintain the session task checklist (add, update status, reorder, clear) shown to the user during multi-step workflows.",
		parameters: {
			type: "object",
			required: ["items"],
			properties: {
				items: {
					type: "array",
					items: {
						type: "object",
						required: ["id", "title", "status"],
						properties: {
							id: { type: "string" },
							title: { type: "string" },
							status: { type: "string", enum: ["pending", "in_progress", "done", "blocked"] },
						},
					},
				},
			},
		},
	},
	memory_save: {
		description:
			"Persist a verified durable fact, preference, or project decision into the permitted memory layer (project or global).",
		parameters: {
			type: "object",
			required: ["content"],
			properties: {
				content: { type: "string", description: "Concise durable memory entry." },
				layer: { type: "string", enum: ["project", "global"], description: "Target memory layer." },
				tags: { type: "array", items: { type: "string" }, description: "Optional retrieval tags." },
			},
		},
	},
	show_image: {
		description:
			"Inspect a local figure or image file visually (PNG, JPEG, WebP, SVG preview) for multimodal QC and publication layout checks.",
		parameters: {
			type: "object",
			required: ["path"],
			properties: {
				path: { type: "string", description: "Workspace path to the image file." },
				caption: { type: "string", description: "Optional caption or check focus." },
			},
		},
	},
	bot_roster: {
		description:
			"List available specialist bots, their descriptions, tool scopes, playbooks, and current availability.",
		parameters: {
			type: "object",
			properties: {
				includeDisabled: { type: "boolean", description: "Include disabled bot definitions." },
			},
		},
	},
};

/** Serialize a resident main-session tool's realistic JSON schema for token budget accounting. */
export function formatResidentToolSchema(toolName: string): string {
	const spec = RESIDENT_TOOL_SCHEMAS[toolName] ?? {
		description: `Resident main-session tool ${toolName}`,
		parameters: { type: "object", properties: { input: { type: "string" } } },
	};
	return JSON.stringify({ name: toolName, description: spec.description, parameters: spec.parameters });
}
