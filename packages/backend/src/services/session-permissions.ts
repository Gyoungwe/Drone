import type { PermissionMode } from "@drone/shared";
import type { PermissionModeRef } from "@gyoungwe/drone-contracts/permissions";

/**
 * Owns the in-memory permission mode attached to each live session.
 *
 * The mode is intentionally not persisted: closing a tab or restarting the
 * host returns the next session to `default`. SessionService still creates and
 * wires the SDK extension, while this service owns the host-facing mode map.
 */
export interface SessionPermissionServicePort {
	createMode(): PermissionModeRef;
	bind(sessionId: string, mode: PermissionModeRef): void;
	remove(sessionId: string): void;
	getMode(sessionId: string): PermissionMode;
	setMode(sessionId: string, mode: PermissionMode): void;
	dispose(): void;
}

export class SessionPermissionService implements SessionPermissionServicePort {
	private readonly modes = new Map<string, PermissionModeRef>();

	createMode(): PermissionModeRef {
		return { current: "default" };
	}

	bind(sessionId: string, mode: PermissionModeRef): void {
		// 兼容内存里残留的旧「严格」档引用：归一化为 default 并关掉本会话的项目内编辑自动放行
		if ((mode.current as string) === "strict") {
			mode.current = "default";
			mode.manualProjectEdits = true;
		}
		this.modes.set(sessionId, mode);
	}

	remove(sessionId: string): void {
		this.modes.delete(sessionId);
	}

	getMode(sessionId: string): PermissionMode {
		return this.modes.get(sessionId)?.current === "fullAccess" ? "fullAccess" : "default";
	}

	setMode(sessionId: string, mode: PermissionMode | "strict"): void {
		const ref = this.modes.get(sessionId);
		if (!ref) throw new Error(`Session not found: ${sessionId}`);
		// 已删的「严格」档（旧调用方）：按 default + 本会话关掉项目内编辑自动放行（T689）
		ref.current = mode === "strict" ? "default" : mode;
		ref.manualProjectEdits = mode === "strict";
	}

	dispose(): void {
		this.modes.clear();
	}
}
