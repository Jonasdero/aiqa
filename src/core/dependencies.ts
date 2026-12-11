// task_dependencies is a many-to-many graph, deliberately separate from the one-to-many
// parent/child epic hierarchy in hierarchy.ts — a task can depend on (be blocked by) any number of
// other tasks, and be depended on by any number of others, independent of who its epic parent is.
export interface DependencyEdge {
  taskId: string;
  dependsOnId: string;
}

/**
 * Would adding the edge `taskId -> dependsOnId` (taskId depends on dependsOnId) create a cycle in
 * the dependency graph described by `edges`? True for direct self-dependency, and true whenever
 * `dependsOnId` can already reach `taskId` by following existing depends-on edges (i.e. taskId is,
 * directly or transitively, already a dependency of dependsOnId) — adding the new edge would close
 * that loop. Pure function: does not mutate `edges`, throws nothing, just answers yes/no so callers
 * (store.ts's addDependency) can decide whether to reject the insert.
 */
export function wouldCreateCycle(taskId: string, dependsOnId: string, edges: DependencyEdge[]): boolean {
  if (taskId === dependsOnId) return true;

  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    const list = adjacency.get(edge.taskId) ?? [];
    list.push(edge.dependsOnId);
    adjacency.set(edge.taskId, list);
  }

  // DFS from dependsOnId looking for a path back to taskId — if one exists, taskId already
  // (transitively) depends on dependsOnId, so dependsOnId depending on taskId too would cycle.
  const visited = new Set<string>();
  const stack = [dependsOnId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === taskId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const next of adjacency.get(current) ?? []) stack.push(next);
  }
  return false;
}
