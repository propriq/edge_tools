export type SplitDir = "row" | "col";
export type DropQuadrant = "left" | "right" | "top" | "bottom";

export interface PendingTerminalCommand {
  command: string;
  appendEnter: boolean;
}

export interface TermPaneLeaf {
  type: "leaf";
  id: string;
  deviceId: string;
  sessionId: string | null;
  title: string;
  cwd?: string;
  initCmd?: string;
  skipDeviceInit?: boolean;
  hasOpenedOnce?: boolean;
  initCmdConsumed?: boolean;
  pendingCommand?: PendingTerminalCommand;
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

export interface LayoutRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PaneLayoutEntry {
  leaf: TermPaneLeaf;
  rect: LayoutRect;
}

export interface SplitterLayoutEntry {
  splitId: string;
  dir: SplitDir;
  ratio: number;
  parentRect: LayoutRect;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SplitTreeLayout {
  panes: PaneLayoutEntry[];
  splitters: SplitterLayoutEntry[];
}

export const MIN_SPLIT_RATIO = 0.18;
export const MAX_SPLIT_RATIO = 0.82;

export function clampSplitRatio(ratio: number): number {
  return Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, ratio));
}

/**
 * Computes flat normalized [0..1] rects for every leaf pane and splitter divider in a split tree.
 * Rendering panes in a flat keyed list using these rects prevents React from unmounting/remounting
 * surviving `XtermPane` instances when a sibling pane is split, closed, or zoomed.
 */
export function computeSplitLayout(
  node: TermNode,
  ratioOverrides?: Record<string, number>,
): SplitTreeLayout {
  const panes: PaneLayoutEntry[] = [];
  const splitters: SplitterLayoutEntry[] = [];

  const visit = (cur: TermNode, rect: LayoutRect): void => {
    if (cur.type === "leaf") {
      panes.push({ leaf: cur, rect });
      return;
    }
    const rawRatio = ratioOverrides?.[cur.id] ?? cur.ratio;
    const ratio = clampSplitRatio(rawRatio);
    if (cur.dir === "row") {
      const aWidth = rect.width * ratio;
      const splitX = rect.left + aWidth;
      splitters.push({
        splitId: cur.id,
        dir: "row",
        ratio,
        parentRect: rect,
        left: splitX,
        top: rect.top,
        width: 0,
        height: rect.height,
      });
      visit(cur.a, {
        left: rect.left,
        top: rect.top,
        width: aWidth,
        height: rect.height,
      });
      visit(cur.b, {
        left: splitX,
        top: rect.top,
        width: rect.width - aWidth,
        height: rect.height,
      });
    } else {
      const aHeight = rect.height * ratio;
      const splitY = rect.top + aHeight;
      splitters.push({
        splitId: cur.id,
        dir: "col",
        ratio,
        parentRect: rect,
        left: rect.left,
        top: splitY,
        width: rect.width,
        height: 0,
      });
      visit(cur.a, {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: aHeight,
      });
      visit(cur.b, {
        left: rect.left,
        top: splitY,
        width: rect.width,
        height: rect.height - aHeight,
      });
    }
  };

  visit(node, { left: 0, top: 0, width: 1, height: 1 });
  return { panes, splitters };
}

/**
 * Returns panes in a stable append-only DOM order based on `previousOrder`:
 * existing panes keep their exact relative indices (preventing DOM `insertBefore` moves
 * when a sibling is inserted to the left/top), while removed panes are pruned and new panes
 * are appended at the end. Visual placement is driven purely by each entry's absolute rect.
 */
export function orderPanesStably(
  panes: PaneLayoutEntry[],
  previousOrder: readonly string[],
): { ordered: PaneLayoutEntry[]; nextOrder: string[] } {
  const byId = new Map<string, PaneLayoutEntry>();
  for (const entry of panes) {
    byId.set(entry.leaf.id, entry);
  }
  const ordered: PaneLayoutEntry[] = [];
  const nextOrder: string[] = [];
  for (const id of previousOrder) {
    const entry = byId.get(id);
    if (entry) {
      ordered.push(entry);
      nextOrder.push(id);
      byId.delete(id);
    }
  }
  for (const entry of panes) {
    if (byId.has(entry.leaf.id)) {
      ordered.push(entry);
      nextOrder.push(entry.leaf.id);
      byId.delete(entry.leaf.id);
    }
  }
  return { ordered, nextOrder };
}

export function setSplitRatio(node: TermNode, splitId: string, ratio: number): TermNode {
  if (node.type === "leaf") return node;
  const clamped = clampSplitRatio(ratio);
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
