import { collectDeliveries, type MemoryEntries } from "@drone/shared";
import { useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { isDraftSessionId, useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";

const fail = (error: unknown) =>
	pushToast("error", "message.v2.panel.loadFailed", String((error as Error)?.message ?? error));

/**
 * 本会话 Pi 实际读进上下文的说明文件（AGENTS.override.md / AGENTS.md / CLAUDE.md …：全局 agent 目录 + 工作目录
 * 及其各级上级），由宿主从会话的 ResourceLoader 读出（getLoadedResources.contextFiles），界面不另算规则。
 * 草稿会话还没有 Pi 会话，不读。
 */
function useContextFiles(sessionId: string | null): string[] {
	const [files, setFiles] = useState<string[]>([]);
	useEffect(() => {
		setFiles([]);
		if (!sessionId || isDraftSessionId(sessionId)) return;
		let live = true;
		void getPi()
			.getLoadedResources(sessionId)
			.then((resources) => live && setFiles((resources.contextFiles ?? []).map((file) => file.path)), fail);
		return () => {
			live = false;
		};
	}, [sessionId]);
	return files;
}

/** 进上下文的记忆（宿主读，工作目录一变就重读）。 */
function useMemoryEntries(cwd: string | null): MemoryEntries | null {
	const [memory, setMemory] = useState<MemoryEntries | null>(null);
	useEffect(() => {
		let live = true;
		setMemory(null);
		void getPi()
			.memoryEntries(cwd)
			.then((entries) => live && setMemory(entries), fail);
		return () => {
			live = false;
		};
	}, [cwd]);
	return memory;
}

/**
 * 右侧栏的会话上下文：工作目录、本会话交付过的文件、任务清单、上传的图片（来自会话记录），
 * Pi 加载的说明文件与进上下文的记忆（宿主读）。
 */
export function usePaneContext() {
	const sessionId = useSessionsStore((s) => s.activeSessionId);
	const cwd = useSessionsStore((s) => s.cwd);
	const transcript = useTranscriptStore((s) => selectTranscript(s, sessionId));
	const deliveries = useMemo(() => collectDeliveries(transcript.messages), [transcript.messages]);
	const instructions = useContextFiles(sessionId);
	const memory = useMemoryEntries(cwd);
	return { cwd, messages: transcript.messages, todos: transcript.todos, deliveries, instructions, memory };
}
