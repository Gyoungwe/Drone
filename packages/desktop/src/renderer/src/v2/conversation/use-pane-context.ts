import { collectDeliveries, type MemoryEntries } from "@drone/shared";
import { useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";
import { INSTRUCTION_FILES } from "./pane-model";

const missing = (error: unknown) => /ENOENT|no such file/i.test(String((error as Error)?.message ?? error));

/** 项目说明文件：依次试 AGENTS.md / CLAUDE.md，只把「不存在」当作没有；别的读取失败照常上抛。 */
async function findInstructions(cwd: string): Promise<string | null> {
	for (const name of INSTRUCTION_FILES) {
		try {
			await getPi().previewFile(name, cwd, true);
			return name;
		} catch (error) {
			if (!missing(error)) throw error;
		}
	}
	return null;
}

const fail = (error: unknown) =>
	pushToast("error", "message.v2.panel.loadFailed", String((error as Error)?.message ?? error));

/**
 * 右侧栏的会话上下文：工作目录、本会话交付过的文件、任务清单、上传的图片（来自会话记录），
 * 项目说明文件与进上下文的记忆（宿主读，工作目录一变就重读）。
 */
export function usePaneContext() {
	const sessionId = useSessionsStore((s) => s.activeSessionId);
	const cwd = useSessionsStore((s) => s.cwd);
	const transcript = useTranscriptStore((s) => selectTranscript(s, sessionId));
	const deliveries = useMemo(() => collectDeliveries(transcript.messages), [transcript.messages]);
	const [instructions, setInstructions] = useState<string | null>(null);
	const [memory, setMemory] = useState<MemoryEntries | null>(null);
	useEffect(() => {
		let live = true;
		setInstructions(null);
		setMemory(null);
		if (cwd) void findInstructions(cwd).then((name) => live && setInstructions(name), fail);
		void getPi()
			.memoryEntries(cwd)
			.then((entries) => live && setMemory(entries), fail);
		return () => {
			live = false;
		};
	}, [cwd]);
	return { cwd, messages: transcript.messages, todos: transcript.todos, deliveries, instructions, memory };
}
