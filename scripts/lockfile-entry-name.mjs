// Lockfile entries are keyed by their position in the lock tree, and the key means different
// things per lockfile version: `node_modules/@scope/name` (or a nested
// `node_modules/a/node_modules/b`) in the version 2/3 `packages` map, and the bare package name
// — scope included — in the legacy version 1 `dependencies` map. A workspace link such as
// `packages/ai` has no `node_modules/` marker at all and is its own directory path.

export function lockfileEntryName(lockPath, entry) {
	if (entry?.name) return entry.name;
	if (!lockPath) return "<root>";
	const marker = "node_modules/";
	const index = lockPath.lastIndexOf(marker);
	// No marker: this is a version 1 key, which is already the full package name.
	if (index === -1) return lockPath;
	const parts = lockPath.slice(index + marker.length).split("/");
	return parts[0]?.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
}
