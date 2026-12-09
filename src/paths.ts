/**
 * Lexical path canonicalisation for location comparisons. Equivalent paths
 * written differently (trailing slash, duplicate slashes, `.`/`..`
 * segments, backslashes) must compare equal when matching a team's
 * recorded location or a member's worktree. This is purely lexical — no
 * filesystem access — so symlinked prefixes are NOT resolved; it only
 * normalizes string form. Persisted location strings are never rewritten;
 * comparisons canonicalize both sides.
 */
export function canonicalPath(path: string): string {
  const trimmed = path.trim().replaceAll("\\", "/");
  const absolute = trimmed.startsWith("/");
  const segments: string[] = [];
  for (const segment of trimmed.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (!absolute) {
        segments.push("..");
      }
      continue;
    }
    segments.push(segment);
  }
  const joined = segments.join("/");
  if (absolute) return `/${joined}`;
  return joined === "" ? "." : joined;
}

export function samePath(a: string, b: string): boolean {
  return canonicalPath(a) === canonicalPath(b);
}
