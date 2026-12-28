// Path copying keeps readers on their original snapshot. Every edit rebuilds
// only the search path and the nodes involved in balancing an AVL tree.
type Tree<T> = Branch<T> | undefined;
class Branch<T> {
  readonly height: number;
  constructor(
    readonly value: T,
    readonly left: Tree<T>,
    readonly right: Tree<T>,
  ) {
    this.height = Math.max(height(left), height(right)) + 1;
  }
}

function height<T>(tree: Tree<T>): number {
  return tree?.height ?? 0;
}

function balance<T>(value: T, left: Tree<T>, right: Tree<T>): Branch<T> {
  if (left && left.height > height(right) + 1) {
    if (height(left.left) >= height(left.right))
      return new Branch(left.value, left.left, new Branch(value, left.right, right));
    const middle = left.right!;
    return new Branch(
      middle.value,
      new Branch(left.value, left.left, middle.left),
      new Branch(value, middle.right, right),
    );
  }
  if (right && right.height > height(left) + 1) {
    if (height(right.right) >= height(right.left))
      return new Branch(right.value, new Branch(value, left, right.left), right.right);
    const middle = right.left!;
    return new Branch(
      middle.value,
      new Branch(value, left, middle.left),
      new Branch(right.value, middle.right, right.right),
    );
  }
  return new Branch(value, left, right);
}

type Compare<T> = (a: T, b: T) => number;

function edit<T>(tree: Tree<T>, item: T, order: Compare<T>, remove: boolean): Tree<T> {
  if (!tree) return remove ? undefined : new Branch(item, undefined, undefined);
  const { value, left, right } = tree;
  const d = order(item, value);
  if (d < 0) return balance(value, edit(left, item, order, remove), right);
  if (d > 0) return balance(value, left, edit(right, item, order, remove));
  if (!remove) return new Branch(item, left, right);
  if (!left) return right;
  if (!right) return left;
  let successor = right;
  while (successor.left) successor = successor.left;
  return balance(successor.value, left, edit(right, successor.value, order, true));
}

// A prefix search can match an entire interval of ordered entries.
function* matches<T>(tree: Tree<T>, probe?: (item: T) => number): IterableIterator<T> {
  if (!tree) return;
  const d = probe?.(tree.value) ?? 0;
  if (d >= 0) yield* matches(tree.left, probe);
  if (d === 0) yield tree.value;
  if (d <= 0) yield* matches(tree.right, probe);
}

export class OrderedSet<T> implements Iterable<T> {
  constructor(
    private readonly order: Compare<T>,
    private readonly root?: Branch<T>,
  ) {}
  add(item: T) {
    return new OrderedSet(this.order, edit(this.root, item, this.order, false));
  }
  delete(item: T) {
    return new OrderedSet(this.order, edit(this.root, item, this.order, true));
  }
  [Symbol.iterator]() {
    return matches(this.root);
  }
  matches(probe: (item: T) => number) {
    return matches(this.root, probe);
  }
  find(probe: (item: T) => number): T | undefined {
    let tree = this.root;
    while (tree) {
      const d = probe(tree.value);
      if (d === 0) return tree.value;
      tree = d > 0 ? tree.left : tree.right;
    }
    return undefined;
  }
}
