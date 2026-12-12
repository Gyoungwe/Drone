/** Spawn request shape also consumed by child-mcp. The pi-core entry owns all prompt rendering. */
export interface MemoryAccessLike {
	readonly project?: unknown;
	readonly global?: unknown;
}
