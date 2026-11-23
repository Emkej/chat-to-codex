import path from "node:path";

/**
 * Coordinates broker-owned mutations against agent turns in one process.
 * Callers must supply the revalidated, canonical worktree root. Durable agent
 * claims must be restored before accepting new operations after a restart.
 */
export class TargetReservations {
  private agentTarget?: string;
  private readonly mutations = new Map<string, number>();

  tryAgent(target: string): (() => void) | undefined {
    if (!target) throw new Error("A resolved target is required.");
    if (this.agentTarget !== undefined || [...this.mutations.keys()].some(root => overlaps(root, target))) return undefined;
    this.agentTarget = target;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.agentTarget = undefined;
    };
  }

  tryMutation(target: string): (() => void) | undefined {
    if (!target) throw new Error("A resolved target is required.");
    if (this.agentTarget !== undefined && overlaps(this.agentTarget, target)) return undefined;
    this.mutations.set(target, (this.mutations.get(target) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = this.mutations.get(target)! - 1;
      if (remaining === 0) this.mutations.delete(target);
      else this.mutations.set(target, remaining);
    };
  }
}

function overlaps(a: string, b: string): boolean {
  const contains = (root: string, child: string) => { const rel = path.relative(root, child); return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`)); };
  return contains(a, b) || contains(b, a);
}
