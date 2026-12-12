import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { AUDIT_MAX_BYTES, auditTail, type PermissionAuditEntry } from "@gyoungwe/drone-contracts/permissions";
import { atomicWriteFileSync } from "../fs-json.ts";

/**
 * 权限模式审计日志（spec permission-mode D3）：fullAccess 档下「default 档本会被 ask/deny」
 * 的调用留痕，append-only JSONL。超 1MB 截断头部保留尾部 512KB（tmp+rename 原子替换）。
 * 高危命中频率 = 人工可审计量级，同步 IO 即可；写失败 catch 不阻塞工具调用。
 */
export class PermissionAuditLog {
	constructor(private readonly path: string) {}

	record(entry: PermissionAuditEntry): void {
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			appendFileSync(this.path, `${JSON.stringify(entry)}\n`, "utf8");
			this.truncateIfNeeded();
		} catch {
			// 审计失败不阻塞工具调用（宁缺审计不断会话）
		}
	}

	private truncateIfNeeded(): void {
		try {
			const size = statSync(this.path).size;
			if (size <= AUDIT_MAX_BYTES) return;
			const content = readFileSync(this.path, "utf8");
			atomicWriteFileSync(this.path, auditTail(content));
		} catch {
			// 截断失败下一轮再试
		}
	}
}
