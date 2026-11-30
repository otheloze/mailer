export type AppErrorRow = {
  route: string | null;
  method: string | null;
  path: string | null;
  message: string;
  digest: string | null;
  stack: string | null;
};

const clip = (value: string | null | undefined, max: number) => (value ? value.slice(0, max) : null);

/**
 * Shapes an unhandled server error for the app_errors table. Keeps only the path
 * (query strings can carry tokens or emails) and a short stack excerpt.
 */
export function toAppErrorRow(error: unknown, request: { path?: string; method?: string }, context: { routePath?: string }): AppErrorRow {
  const err = error instanceof Error ? error : new Error(typeof error === "string" ? error : "Unknown error");
  const digest = (err as Error & { digest?: unknown }).digest;
  return {
    route: clip(context.routePath, 300),
    method: clip(request.method, 10),
    path: clip(request.path?.split("?")[0], 300),
    message: clip(err.message || err.name, 1000) ?? "Unknown error",
    digest: typeof digest === "string" ? clip(digest, 100) : null,
    stack: clip(err.stack?.split("\n").slice(0, 8).join("\n"), 2000),
  };
}

export type ErrorGroup = { message: string; route: string | null; count: number; lastSeen: string };

/** Groups recent errors by route and message, most frequent first. */
export function groupAppErrors(rows: { message: string; route: string | null; created_at: string }[]): ErrorGroup[] {
  const groups = new Map<string, ErrorGroup>();
  for (const row of rows) {
    const key = `${row.route ?? ""}\u0000${row.message}`;
    const group = groups.get(key);
    if (group) {
      group.count++;
      if (row.created_at > group.lastSeen) group.lastSeen = row.created_at;
    } else {
      groups.set(key, { message: row.message, route: row.route, count: 1, lastSeen: row.created_at });
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || b.lastSeen.localeCompare(a.lastSeen));
}
