/** Per-effect lifetime and request ordering; one shared cancellation ref cannot distinguish old sessions. */
export function createContextUsageRefresh<T>(
	fetchUsage: () => Promise<T | null>,
	update: (value: T | null) => void,
) {
	let alive = true;
	let request = 0;
	return {
		async refresh() {
			const current = ++request;
			try {
				const value = await fetchUsage();
				if (alive && current === request) update(value);
			} catch {
				if (alive && current === request) update(null);
			}
		},
		dispose() {
			alive = false;
			request++;
		},
	};
}
