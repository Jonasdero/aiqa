export interface HierarchyTaskRef {
  id: string;
  role?: string;
  parent_id?: string | null;
}

/**
 * Validates that assigning `parentId` as the parent of `childId` respects the
 * hierarchy invariants: no self-parenting, parent must be an existing epic,
 * no multi-level nesting (a task with its own children cannot become a
 * child), and epics can never themselves be children.
 *
 * Pure function: throws a descriptive Error on violation, returns void on
 * success. Does not mutate `tasks`.
 */
export function validateParentAssignment(
  childId: string,
  parentId: string | null,
  tasks: HierarchyTaskRef[]
): void {
  if (parentId === null) return;

  if (parentId === childId) {
    throw new Error(`Task ${childId} cannot be its own parent`);
  }

  const parent = tasks.find((t) => t.id === parentId);
  if (!parent) {
    throw new Error(`Parent task ${parentId} does not exist`);
  }
  if (parent.role !== "epic") {
    throw new Error(`Parent task ${parentId} must have role "epic" (found ${parent.role ?? "none"})`);
  }

  const child = tasks.find((t) => t.id === childId);
  if (child && child.role === "epic") {
    throw new Error(`Task ${childId} is an epic and cannot be assigned a parent`);
  }

  const hasChildren = tasks.some((t) => t.id !== childId && t.parent_id === childId);
  if (hasChildren) {
    throw new Error(`Task ${childId} already has children and cannot itself be assigned a parent`);
  }

  // Defense in depth: only epics may be parents, and epics cannot themselves
  // have a parent_id (enforced above), so a parent should never already have
  // a parent_id. This assertion should be unreachable given the checks above.
  if (parent.parent_id) {
    throw new Error(`Parent task ${parentId} already has a parent and cannot receive further nesting`);
  }
}
