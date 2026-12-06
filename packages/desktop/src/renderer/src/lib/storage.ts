/**
 * 统一的本机 localStorage 安全读写封装：
 * - 内置可用性探测与 try/catch（抵御隐私模式、QuotaExceededError、jsdom/SSR 缺省）
 * - JSON 读取强制走运行时类型守卫，杜绝无校验 `as T`
 * - 支持 legacyKeys 一次性迁移读取，不丢失用户已有状态
 */

function storageOrNull(): Storage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
}

export function readStorageString(key: string, legacyKeys: readonly string[] = []): string | null {
	const store = storageOrNull();
	if (!store) return null;
	try {
		const current = store.getItem(key);
		if (current !== null) return current;
		for (const legacy of legacyKeys) {
			const oldVal = store.getItem(legacy);
			if (oldVal !== null) {
				try {
					store.setItem(key, oldVal);
				} catch {
					// 迁移写入失败仍返回旧值
				}
				return oldVal;
			}
		}
		return null;
	} catch {
		return null;
	}
}

export function writeStorageString(key: string, value: string): boolean {
	const store = storageOrNull();
	if (!store) return false;
	try {
		store.setItem(key, value);
		return true;
	} catch {
		return false;
	}
}

export function removeStorageItem(key: string): void {
	const store = storageOrNull();
	if (!store) return;
	try {
		store.removeItem(key);
	} catch {
		// ignore storage failure
	}
}

export function readStorageJson<T>(
	key: string,
	guard: (value: unknown) => value is T,
	fallback: T,
	legacyKeys: readonly string[] = [],
): T {
	const raw = readStorageString(key, legacyKeys);
	if (raw === null) return fallback;
	try {
		const parsed: unknown = JSON.parse(raw);
		return guard(parsed) ? parsed : fallback;
	} catch {
		return fallback;
	}
}

export function writeStorageJson(key: string, value: unknown): boolean {
	try {
		return writeStorageString(key, JSON.stringify(value));
	} catch {
		return false;
	}
}
