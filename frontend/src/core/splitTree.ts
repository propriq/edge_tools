export type SplitDir = "row" | "col";
export type DropQuadrant = "left" | "right" | "top" | "bottom";

export interface TermPaneLeaf {
  type: "leaf";
  id: string;
  deviceId: string;
  sessionId: string | null;
  title: string;
  cwd?: string;
}

export interface TermSplitNode {
  type: "split";
  id: string;
  dir: SplitDir;
  ratio: number; // 0.18 .. 0.82
  a: TermNode;
  b: TermNode;
}

export type TermNode = TermPaneLeaf | TermSplitNode;

export function collectLeaves(node: TermNode, out: TermPaneLeaf[] = []): TermPaneLeaf[] {
  if (node.type === "leaf") {
    out.push(node);
    return out;
  }
  collectLeaves(node.a, out);
  collectLeaves(node.b, out);
  return out;
}

export function findLeaf(node: TermNode, paneId: string): TermPaneLeaf | null {
  if (node.type === "leaf") return node.id === paneId ? node : null;
  return findLeaf(node.a, paneId) || findLeaf(node.b, paneId);
}

export function updateLeaf(
  node: TermNode,
  paneId: string,
  updater: (leaf: TermPaneLeaf) => TermPaneLeaf,
): TermNode {
  if (node.type === "leaf") {
    return node.id === paneId ? updater(node) : node;
  }
  const nextA = updateLeaf(node.a, paneId, updater);
  const nextB = updateLeaf(node.b, paneId, updater);
  if (nextA === node.a && nextB === node.b) return node;
  return { ...node, a: nextA, b: nextB };
}

export function splitLeaf(
  node: TermNode,
  targetPaneId: string,
  quadrant: DropQuadrant,
  newLeaf: TermPaneLeaf,
  splitId: string,
): TermNode {
  const dir: SplitDir = quadrant === "left" || quadrant === "right" ? "row" : "col";
  const before = quadrant === "left" || quadrant === "top";

  if (node.type === "leaf") {
    if (node.id !== targetPaneId) return node;
    return {
      type: "split",
      id: splitId,
      dir,
      ratio: 0.5,
      a: before ? newLeaf : node,
      b: before ? node : newLeaf,
    };
  }

  const nextA = splitLeaf(node.a, targetPaneId, quadrant, newLeaf, splitId);
  if (nextA !== node.a) return { ...node, a: nextA };
  const nextB = splitLeaf(node.b, targetPaneId, quadrant, newLeaf, splitId);
  if (nextB !== node.b) return { ...node, b: nextB };
  return node;
}

export function removeLeaf(node: TermNode, targetPaneId: string): TermNode | null {
  if (node.type === "leaf") {
    return node.id === targetPaneId ? null : node;
  }
  if (node.a.type === "leaf" && node.a.id === targetPaneId) return node.b;
  if (node.b.type === "leaf" && node.b.id === targetPaneId) return node.a;

  const nextA = removeLeaf(node.a, targetPaneId);
  if (nextA === null) return node.b;
  const nextB = removeLeaf(node.b, targetPaneId);
  if (nextB === null) return node.a;

  if (nextA === node.a && nextB === node.b) return node;
  return { ...node, a: nextA, b: nextB };
}

export function setSplitRatio(node: TermNode, splitId: string, ratio: number): TermNode {
  if (node.type === "leaf") return node;
  const clamped = Math.max(0.18, Math.min(0.82, ratio));
  if (node.id === splitId) {
    return { ...node, ratio: clamped };
  }
  const nextA = setSplitRatio(node.a, splitId, clamped);
  const nextB = setSplitRatio(node.b, splitId, clamped);
  if (nextA === node.a && nextB === node.b) return node;
  return { ...node, a: nextA, b: nextB };
}

export function detectDropQuadrant(rect: DOMRect, clientX: number, clientY: number): DropQuadrant {
  const rx = (clientX - rect.left) / Math.max(1, rect.width);
  const ry = (clientY - rect.top) / Math.max(1, rect.height);
  const dists: Array<[DropQuadrant, number]> = [
    ["left", rx],
    ["right", 1 - rx],
    ["top", ry],
    ["bottom", 1 - ry],
  ];
  dists.sort((a, b) => a[1] - b[1]);
  return dists[0][0];
}
