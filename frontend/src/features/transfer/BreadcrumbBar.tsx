import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, Folder, MoreHorizontal } from "lucide-react";
import {
  buildBreadcrumbs,
  computeCollapsedCrumbs,
  type CrumbSeg,
} from "./fileStudioHelpers";

interface BreadcrumbBarProps {
  path: string;
  onNavigate: (targetPath: string) => void;
  onStartEdit: () => void;
}

const SEP_WIDTH_PX = 14;
const ELLIPSIS_WIDTH_PX = 28;
const RIGHT_BREATHING_PX = 8;

export function BreadcrumbBar({ path, onNavigate, onStartEdit }: BreadcrumbBarProps) {
  const crumbs = useMemo(() => buildBreadcrumbs(path), [path]);
  const containerRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const ellipsisBtnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [segWidths, setSegWidths] = useState<number[]>([]);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);

  // Measure actual rendered widths of all segments once per path change
  useLayoutEffect(() => {
    const el = measureRef.current;
    if (!el) return;
    const widths: number[] = [];
    for (let i = 0; i < el.children.length; i++) {
      const child = el.children[i] as HTMLElement;
      widths.push(Math.ceil(child.getBoundingClientRect().width));
    }
    setSegWidths(widths);
  }, [crumbs]);

  // Track available width responsively via ResizeObserver
  useLayoutEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const update = () => {
      const w = Math.floor(node.clientWidth);
      setContainerWidth((prev) => (prev === w ? prev : w));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(node);
    return () => ro.disconnect();
  }, []);

  // Dismiss hidden-ancestors menu on path change, outside click, Escape, or resize
  useEffect(() => {
    setMenuPos(null);
  }, [path]);

  useEffect(() => {
    if (!menuPos) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        menuRef.current?.contains(target) ||
        ellipsisBtnRef.current?.contains(target)
      ) {
        return;
      }
      setMenuPos(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuPos(null);
    };
    const onResize = () => setMenuPos(null);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
  }, [menuPos]);

  const plan = useMemo(
    () =>
      computeCollapsedCrumbs(
        crumbs,
        segWidths,
        Math.max(0, containerWidth - RIGHT_BREATHING_PX),
        SEP_WIDTH_PX,
        ELLIPSIS_WIDTH_PX,
      ),
    [crumbs, segWidths, containerWidth],
  );

  const openEllipsisMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (menuPos) {
      setMenuPos(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - 252);
    setMenuPos({
      left: Math.min(rect.left, maxLeft),
      top: rect.bottom + 5,
    });
  };

  const renderSeg = (c: CrumbSeg, isLast: boolean) => (
    <button
      type="button"
      className={`crumb ${isLast ? "is-cur" : ""}`}
      title={c.path}
      onClick={(e) => {
        e.stopPropagation();
        if (c.path !== path) {
          onNavigate(c.path);
        } else {
          onStartEdit();
        }
      }}
    >
      {c.label}
    </button>
  );

  const hasCollapsed = plan.hidden.length > 0;

  return (
    <div
      ref={containerRef}
      className="crumbs"
      onClick={onStartEdit}
      title={`${path}\n点击路径层级直接跳转 · 点击空白处或当前目录可手动输入路径`}
    >
      {/* Hidden off-flow measurer preserving exact monospace font & padding */}
      <div ref={measureRef} className="crumbs-measure" aria-hidden="true">
        {crumbs.map((c, idx) => (
          <span key={`m-${c.path}-${idx}`} className="crumb">
            {c.label}
          </span>
        ))}
      </div>

      {plan.head.map((c, idx) => {
        const isLast = !hasCollapsed && idx === plan.head.length - 1;
        return (
          <span
            key={`h-${c.path}-${idx}`}
            className={`crumb-node ${isLast ? "is-cur-node" : ""}`}
          >
            {idx > 0 && <ChevronRight className="ic xs crumb-sep" />}
            {renderSeg(c, isLast)}
          </span>
        );
      })}

      {hasCollapsed && (
        <span className="crumb-node">
          <ChevronRight className="ic xs crumb-sep" />
          <button
            ref={ellipsisBtnRef}
            type="button"
            className={`crumb crumb-ellipsis ${menuPos ? "is-open" : ""}`}
            title={`展开被折叠的 ${plan.hidden.length} 级上级目录`}
            aria-label="展开隐藏的上级目录"
            aria-expanded={Boolean(menuPos)}
            onClick={openEllipsisMenu}
          >
            <MoreHorizontal className="ic xs" />
          </button>
        </span>
      )}

      {plan.tail.map((c, idx) => {
        const isLast = idx === plan.tail.length - 1;
        return (
          <span
            key={`t-${c.path}-${idx}`}
            className={`crumb-node ${isLast ? "is-cur-node" : ""}`}
          >
            <ChevronRight className="ic xs crumb-sep" />
            {renderSeg(c, isLast)}
          </span>
        );
      })}

      {menuPos &&
        hasCollapsed &&
        createPortal(
          <div
            ref={menuRef}
            className="crumb-menu"
            style={{ left: menuPos.left, top: menuPos.top }}
            onClick={(e) => e.stopPropagation()}
          >
            {plan.hidden.map((c, idx) => (
              <button
                key={`p-${c.path}-${idx}`}
                type="button"
                className="crumb-menu-item"
                title={c.path}
                onClick={() => {
                  setMenuPos(null);
                  onNavigate(c.path);
                }}
              >
                <Folder className="ic xs crumb-menu-ic" />
                <span className="crumb-menu-label">{c.label}</span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}
