import { compare, type HistoryItem } from './history.js';

type Cursor = Pick<HistoryItem, 'activity_at' | 'request_id'>;
type Node = { row: HistoryItem; priority: number; left?: Node; right?: Node };

// A deterministic treap keeps mutation and seek independent of history length on average.
export class HistoryOrdered {
  private root?: Node;
  size = 0;
  add(row: HistoryItem): void { this.root = insert(this.root, {row, priority:priority(row.request_id)}); this.size++; }
  remove(row: HistoryItem): void { this.root = remove(this.root, row); this.size--; }
  *from(cursor?: Cursor, strict = false): Generator<HistoryItem> {
    const stack: Node[] = [];
    let node = this.root;
    while (node) {
      const order = cursor ? compare(node.row, cursor) : 1;
      if (order > 0 || (!strict && order === 0)) {stack.push(node); node = node.left;}
      else node = node.right;
    }
    while (stack.length) {
      node = stack.pop()!;
      yield node.row;
      node = node.right;
      while (node) {stack.push(node); node = node.left;}
    }
  }
  before(cursor: Cursor): HistoryItem | undefined {
    let node = this.root, found: HistoryItem | undefined;
    while (node) {
      if (compare(node.row, cursor) < 0) {found = node.row; node = node.right;}
      else node = node.left;
    }
    return found;
  }
}
function priority(value: string): number {
  let hash = 2166136261;
  for (const char of value) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return hash >>> 0;
}
function insert(root: Node | undefined, node: Node): Node {
  if (!root) return node;
  const order = compare(node.row, root.row);
  if (order === 0) throw new Error('Duplicate history row');
  if (order < 0) {
    root.left = insert(root.left, node);
    if (root.left.priority < root.priority) {const pivot = root.left; root.left = pivot.right; pivot.right = root; return pivot;}
  } else {
    root.right = insert(root.right, node);
    if (root.right.priority < root.priority) {const pivot = root.right; root.right = pivot.left; pivot.left = root; return pivot;}
  }
  return root;
}
function remove(root: Node | undefined, row: HistoryItem): Node | undefined {
  if (!root) throw new Error('History row missing');
  const order = compare(row, root.row);
  if (order < 0) root.left = remove(root.left, row);
  else if (order > 0) root.right = remove(root.right, row);
  else return merge(root.left, root.right);
  return root;
}
function merge(left?: Node, right?: Node): Node | undefined {
  if (!left) return right;
  if (!right) return left;
  if (left.priority < right.priority) {left.right = merge(left.right, right); return left;}
  right.left = merge(left, right.left); return right;
}
