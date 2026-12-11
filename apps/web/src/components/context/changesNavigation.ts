export function nextDiffPath(paths: readonly string[], currentPath: string | null, direction: -1 | 1): string | null {
  if (paths.length < 2) return null;
  const index = currentPath === null ? -1 : paths.indexOf(currentPath);
  const start = index < 0 ? (direction > 0 ? -1 : 0) : index;
  return paths[(start + direction + paths.length) % paths.length] ?? null;
}

export function matchingChangedPaths(paths: readonly string[], query: string): string[] {
  const normalized = query.trim().toLocaleLowerCase();
  return paths.filter((path) => path.toLocaleLowerCase().includes(normalized));
}
