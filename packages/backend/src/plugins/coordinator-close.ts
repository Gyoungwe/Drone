/** A coordinator stop record; a failed one stays as this run's teardown barrier. */
type StopRecord = { readonly source: { readonly pluginId: string }; readonly promise: Promise<void> };

export interface PluginDisposalFailure {
	readonly plugin: string;
	readonly error: unknown;
}

/**
 * Settle host shutdown after every stop has settled. A failed stop is a plugin disposal
 * failure whose worker has already exited (the process owner waits for the child, killing it
 * after the shutdown budget), so it must not hold the app open: it is returned for the quit
 * path to report. A failed lifecycle transition, or a revoke failure that no stop record
 * explains, is not a disposal failure and still rejects.
 */
export async function settleClose(
	stopping: ReadonlyMap<string, StopRecord>,
	drain: () => Promise<PromiseSettledResult<unknown>[]>,
): Promise<readonly PluginDisposalFailure[] | undefined> {
	const results = await drain();
	const [revoked, transition] = results;
	const failures = (
		await Promise.all(
			[...stopping.values()].map(async ({ source, promise }) => {
				const [stopped] = await Promise.allSettled([promise]);
				return stopped.status === "rejected" ? [{ plugin: source.pluginId, error: stopped.reason }] : [];
			}),
		)
	).flat();
	if (transition?.status === "rejected" || (revoked?.status === "rejected" && !failures.length)) {
		const reasons = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
		throw new AggregateError(reasons, "Plugin runtime shutdown failed");
	}
	return failures.length ? failures : undefined;
}
