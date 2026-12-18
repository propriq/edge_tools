import { useEffect, useMemo, useState } from "react";
import { ChevronRight, CornerLeftUp, PackageOpen, Search } from "lucide-react";
import { FileTypeIcon } from "../../../core/FileTypeIcon";
import { api, extractErrorMessage } from "../../../core/ipc";
import { formatBytes } from "../../../core/runtimeHelpers";
import type {
  ArchiveEntryItem,
  ArchiveListResult,
  FileEndpoint,
  PreviewInspectResult,
} from "../../../core/types";
import { buildArchiveFolderView, normalizeArchiveMemberPath } from "../previewHelpers";

export interface ArchiveViewerProps {
  endpoint: FileEndpoint;
  inspect: PreviewInspectResult;
  /** Preserved across in-modal drill-down so returning from an inner image is instant. */
  cachedList: ArchiveListResult | null;
  onListLoaded: (res: ArchiveListResult) => void;
  cwd: string;
  onCwdChange: (nextCwd: string) => void;
  onOpenMember: (member: ArchiveEntryItem, siblings: ArchiveEntryItem[]) => void;
  onExtractArchive?: () => void;
}

export function ArchiveViewer({
  endpoint,
  inspect,
  cachedList,
  onListLoaded,
  cwd,
  onCwdChange,
  onOpenMember,
  onExtractArchive,
}: ArchiveViewerProps) {
  const [loading, setLoading] = useState(!cachedList);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);

  const data = cachedList;

  useEffect(() => {
    if (cachedList) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void api
      .previewListArchive(endpoint, inspect.path)
      .then((res) => {
        if (cancelled) return;
        onListLoaded(res);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(extractErrorMessage(err));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [endpoint, inspect.path, cachedList, onListLoaded]);

  const folderView = useMemo(
    () => buildArchiveFolderView(data?.entries ?? [], cwd),
    [data, cwd],
  );

  const searchMatches = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q || !data) return null;
    return data.entries.filter((e) => !e.isDir && e.path.toLowerCase().includes(q));
  }, [data, filter]);

  const currentFileSiblings = useMemo(() => {
    if (searchMatches) return searchMatches;
    return folderView.files
      .map((f) => f.entry)
      .filter((e): e is ArchiveEntryItem => Boolean(e));
  }, [searchMatches, folderView.files]);

  // Backspace navigates up inside archive folders; Enter opens selected folder or drills into file
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;

      if (e.key === "Backspace" && cwd) {
        e.preventDefault();
        e.stopPropagation();
        const norm = normalizeArchiveMemberPath(cwd);
        const idx = norm.lastIndexOf("/");
        onCwdChange(idx >= 0 ? norm.slice(0, idx) : "");
        setSelectedPath(null);
        return;
      }

      if (e.key === "Enter" && selectedPath) {
        e.preventDefault();
        e.stopPropagation();
        const dir = folderView.dirs.find((d) => d.path === selectedPath);
        if (dir) {
          onCwdChange(dir.path);
          setSelectedPath(null);
          return;
        }
        const file = currentFileSiblings.find((f) => f.path === selectedPath);
        if (file) {
          onOpenMember(file, currentFileSiblings);
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [cwd, onCwdChange, selectedPath, folderView.dirs, currentFileSiblings, onOpenMember]);

  const ratio =
    data && data.totalUncompressedBytes > 0 && inspect.size > 0
      ? Math.max(0, Math.round((1 - inspect.size / data.totalUncompressedBytes) * 100))
      : null;

  const isSearching = Boolean(searchMatches);

  return (
    <div className="ql-archive-stage">
      <div className="ql-archive-bar">
        {isSearching ? (
          <div className="ql-archive-summary">
            <span>
              搜索命中 <b>{searchMatches!.length}</b> 个文件
            </span>
          </div>
        ) : (
          <nav className="ql-archive-crumbs" aria-label="压缩包内路径">
            {folderView.crumbs.map((c, idx) => {
              const isLast = idx === folderView.crumbs.length - 1;
              return (
                <span key={c.path || "__root"} style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                  {idx > 0 && <ChevronRight className="ic xs ql-crumb-sep" />}
                  <button
                    type="button"
                    className={`ql-crumb ${isLast ? "is-cur" : ""}`}
                    onClick={() => {
                      onCwdChange(c.path);
                      setSelectedPath(null);
                    }}
                  >
                    {c.label}
                  </button>
                </span>
              );
            })}
            {data && (
              <span className="ql-archive-sub">
                · 共 {data.truncated ? `${data.entries.length}+` : data.totalCount} 项
                {data.totalUncompressedBytes > 0
                  ? ` · 解压约 ${formatBytes(data.totalUncompressedBytes)}`
                  : ""}
                {ratio !== null && ratio > 0 ? ` (${ratio}%)` : ""}
              </span>
            )}
          </nav>
        )}

        <div className="ql-archive-search">
          <Search className="ic xs muted" />
          <input
            type="text"
            placeholder="筛选包内文件…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                if (filter) setFilter("");
                else e.currentTarget.blur();
                return;
              }
              e.stopPropagation();
            }}
          />
        </div>
      </div>

      {data?.note && <div className="ql-archive-note">{data.note}</div>}

      <div className="ql-archive-list">
        {loading && <div className="ql-center-state muted">正在零下载读取压缩包索引…</div>}
        {error && <div className="ql-center-state ql-err">读取压缩包目录失败：{error}</div>}

        {!loading && !error && data && isSearching && (
          <>
            {searchMatches!.length === 0 ? (
              <div className="ql-center-state muted">没有匹配的包内文件</div>
            ) : (
              searchMatches!.map((item, idx) => {
                const norm = normalizeArchiveMemberPath(item.path);
                const slash = norm.lastIndexOf("/");
                const base = slash >= 0 ? norm.slice(slash + 1) : norm;
                const dirHint = slash >= 0 ? norm.slice(0, slash) : "";
                return (
                  <div
                    key={`${item.path}-${idx}`}
                    className={`ql-archive-row ${selectedPath === item.path ? "is-sel" : ""}`}
                    onClick={() => setSelectedPath(item.path)}
                    onDoubleClick={() => onOpenMember(item, currentFileSiblings)}
                  >
                    <FileTypeIcon name={base} isDir={false} size="sm" />
                    <span className="ql-archive-path" title={item.path}>
                      {base}
                      {dirHint && <span className="ql-archive-sub">{dirHint}</span>}
                    </span>
                    <span className="ql-archive-hint">双击预览</span>
                    <span className="ql-archive-size">{formatBytes(item.size)}</span>
                    <span className="ql-archive-time">{item.mtime ?? ""}</span>
                  </div>
                );
              })
            )}
          </>
        )}

        {!loading && !error && data && !isSearching && (
          <>
            {cwd && (
              <div
                className="ql-archive-row"
                onClick={() => {
                  const norm = normalizeArchiveMemberPath(cwd);
                  const idx = norm.lastIndexOf("/");
                  onCwdChange(idx >= 0 ? norm.slice(0, idx) : "");
                  setSelectedPath(null);
                }}
              >
                <CornerLeftUp className="ic xs muted" />
                <span className="ql-archive-path muted">返回上一级目录</span>
                <span className="ql-archive-hint">Backspace</span>
                <span className="ql-archive-size" />
                <span className="ql-archive-time" />
              </div>
            )}

            {folderView.dirs.length === 0 && folderView.files.length === 0 ? (
              <div className="ql-center-state muted">当前目录为空</div>
            ) : (
              <>
                {folderView.dirs.map((dir) => (
                  <div
                    key={`dir:${dir.path}`}
                    className={`ql-archive-row ${selectedPath === dir.path ? "is-sel" : ""}`}
                    onClick={() => setSelectedPath(dir.path)}
                    onDoubleClick={() => {
                      onCwdChange(dir.path);
                      setSelectedPath(null);
                    }}
                  >
                    <FileTypeIcon name={dir.name} isDir size="sm" />
                    <span className="ql-archive-path" title={dir.path}>
                      {dir.name}
                      {dir.itemCount !== undefined && dir.itemCount > 0 && (
                        <span className="ql-archive-sub">{dir.itemCount} 项</span>
                      )}
                    </span>
                    <span className="ql-archive-hint">进入</span>
                    <span className="ql-archive-size">
                      {dir.size > 0 ? formatBytes(dir.size) : "目录"}
                    </span>
                    <span className="ql-archive-time">{dir.mtime ?? ""}</span>
                  </div>
                ))}

                {folderView.files.map((f) => (
                  <div
                    key={`file:${f.path}`}
                    className={`ql-archive-row ${selectedPath === f.path ? "is-sel" : ""}`}
                    onClick={() => setSelectedPath(f.path)}
                    onDoubleClick={() => {
                      if (f.entry) onOpenMember(f.entry, currentFileSiblings);
                    }}
                  >
                    <FileTypeIcon name={f.name} isDir={false} size="sm" />
                    <span className="ql-archive-path" title={f.path}>
                      {f.name}
                    </span>
                    <span className="ql-archive-hint">双击预览</span>
                    <span className="ql-archive-size">{formatBytes(f.size)}</span>
                    <span className="ql-archive-time">{f.mtime ?? ""}</span>
                  </div>
                ))}
              </>
            )}
          </>
        )}
      </div>

      {onExtractArchive && (
        <div className="ql-dock">
          <button
            type="button"
            className="ql-dock-btn is-primary"
            onClick={onExtractArchive}
            title="在当前目录解压此压缩包"
          >
            <PackageOpen className="ic xs" />
            <span>就地解压到当前目录</span>
          </button>
        </div>
      )}
    </div>
  );
}
