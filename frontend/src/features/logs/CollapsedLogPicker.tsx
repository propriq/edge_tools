import { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  Check,
  ChevronDown,
  Columns2,
  FileText,
  FolderCog,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { Popover } from "../../core/Popover";
import { formatBytes } from "../../core/runtimeHelpers";
import type { LogDateGroup } from "../../core/types";
import { makeLogKey, type LogTabMeta } from "../../store/types";

interface CollapsedLogPickerProps {
  deviceId: string;
  activeDate: string;
  previewableDates: readonly LogDateGroup[];
  activeTabKey: string | null;
  openTabKeys: ReadonlySet<string>;
  loading?: boolean;
  logRootPath?: string;
  onOpenLog: (tab: LogTabMeta, splitCompare?: boolean) => void;
  onJumpLatest: () => void;
  onRefresh: () => void;
  onEditLogRoot?: () => void;
}

function formatDateChipLabel(group: LogDateGroup): string {
  if (group.isToday) return `今天 ${group.date.slice(5)}`;
  if (group.label.startsWith("昨天")) return `昨天 ${group.date.slice(5)}`;
  return group.date.slice(5);
}

export function CollapsedLogPicker({
  deviceId,
  activeDate,
  previewableDates,
  activeTabKey,
  openTabKeys,
  loading = false,
  logRootPath,
  onOpenLog,
  onJumpLatest,
  onRefresh,
  onEditLogRoot,
}: CollapsedLogPickerProps) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [menuDate, setMenuDate] = useState("");
  const btnRef = useRef<HTMLButtonElement>(null);

  const latestGroup = previewableDates[0] ?? null;
  const latestDate = latestGroup?.date ?? "";

  const pickerDateGroup = useMemo(
    () => previewableDates.find((g) => g.date === activeDate) ?? latestGroup,
    [previewableDates, activeDate, latestGroup],
  );
  const pickerDate = pickerDateGroup?.date ?? "";
  const isPickerPastDay = Boolean(latestDate && pickerDate && pickerDate !== latestDate);

  // Sync popover viewed date when opening or when activeDate changes externally (e.g. jump to latest)
  useEffect(() => {
    if (open) {
      setMenuDate(pickerDate);
    }
  }, [open, pickerDate]);

  if (!pickerDateGroup) {
    return (
      <>
        <button
          ref={btnRef}
          type="button"
          className="tab-day"
          onClick={() => setOpen((v) => !v)}
          title={
            logRootPath
              ? `当前日志目录：${logRootPath}\n点击重新扫描或修改默认日志目录`
              : "点击重新扫描或修改默认日志目录"
          }
        >
          <FileText className="ic xs" />
          <span>{loading ? "扫描日志…" : "日志目录"}</span>
          <ChevronDown className="ic xs tab-day-chev" />
        </button>

        <Popover
          open={open}
          anchorRef={btnRef}
          onClose={() => setOpen(false)}
          width={300}
          align="left"
        >
          <div className="pop-h log-pick-head">
            <div className="log-pick-title">
              <b>按天日志</b>
              <span className="muted small">未发现日志</span>
            </div>
            <button
              type="button"
              className="log-pick-ref"
              title="重新扫描日志目录"
              onClick={onRefresh}
            >
              <RefreshCw className={`ic xs ${loading ? "spin" : ""}`} />
            </button>
          </div>
          <div className="log-pick-empty-box">
            <div className="log-pick-empty-msg">
              当前默认日志目录下暂未扫描到可预览文本日志：
            </div>
            {logRootPath && <code className="log-pick-empty-path">{logRootPath}</code>}
            <div className="log-pick-empty-ops">
              <button
                type="button"
                className="btn xs"
                onClick={onRefresh}
              >
                <RefreshCw className={`ic xs ${loading ? "spin" : ""}`} />
                重新扫描
              </button>
              {onEditLogRoot && (
                <button
                  type="button"
                  className="btn xs primary"
                  onClick={() => {
                    setOpen(false);
                    onEditLogRoot();
                  }}
                >
                  <FolderCog className="ic xs" />
                  修改日志目录
                </button>
              )}
            </div>
          </div>
        </Popover>
      </>
    );
  }

  const viewGroup =
    previewableDates.find((g) => g.date === menuDate) ?? pickerDateGroup;
  const viewDate = viewGroup.date;
  const viewFiles = viewGroup.files;
  const filteredFiles = filter.trim()
    ? viewFiles.filter((f) =>
        f.name.toLowerCase().includes(filter.trim().toLowerCase()),
      )
    : viewFiles;

  const btnLabel = isPickerPastDay
    ? `${pickerDate.slice(5)} 历史`
    : pickerDateGroup.isToday
      ? `今天 · ${pickerDate.slice(5)}`
      : `最新 · ${pickerDate.slice(5)}`;

  const showJumpLatest =
    Boolean(latestDate) && (isPickerPastDay || viewDate !== latestDate);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`tab-day ${isPickerPastDay ? "is-past" : ""}`}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) {
            setFilter("");
            setMenuDate(pickerDate);
          }
        }}
        title={
          isPickerPastDay
            ? `当前停留在历史日期 ${pickerDate}（最新为 ${latestDate}）\n点击切换日志或一键回到最新`
            : `默认跟随最新日期日志 (${pickerDate})\n点击快捷切换日志文件或翻看历史日期`
        }
      >
        <FileText className="ic xs" />
        <span>{btnLabel}</span>
        <em className="tab-day-cnt">{pickerDateGroup.files.length}</em>
        <ChevronDown className="ic xs tab-day-chev" />
      </button>

      <Popover
        open={open}
        anchorRef={btnRef}
        onClose={() => setOpen(false)}
        width={328}
        align="left"
      >
        <div className="pop-h log-pick-head">
          <div className="log-pick-title">
            <b>{viewGroup.label || viewDate}</b>
            <span className="muted small">{viewFiles.length} 个日志</span>
          </div>
          <div className="log-pick-head-ops">
            {showJumpLatest && (
              <button
                type="button"
                className="log-pick-latest-btn"
                title={`切换到最新日期 (${latestDate}) 并恢复自动跟随`}
                onClick={() => {
                  setFilter("");
                  setMenuDate(latestDate);
                  onJumpLatest();
                }}
              >
                <Sparkles className="ic xs" />
                <span>回到最新</span>
              </button>
            )}
            <button
              type="button"
              className="log-pick-ref"
              title="重新扫描最新日期日志"
              onClick={onRefresh}
            >
              <RefreshCw className={`ic xs ${loading ? "spin" : ""}`} />
            </button>
          </div>
        </div>

        {previewableDates.length > 1 && (
          <div className="log-pick-dates" role="tablist" aria-label="选择日志日期">
            {previewableDates.map((g) => {
              const isSelected = g.date === viewDate;
              const isLatest = g.date === latestDate;
              return (
                <button
                  key={g.date}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`log-pick-dchip ${isSelected ? "is-on" : ""} ${
                    isLatest ? "is-latest" : ""
                  }`}
                  title={`${g.date} · ${g.files.length} 个日志`}
                  onClick={() => {
                    setMenuDate(g.date);
                    setFilter("");
                  }}
                >
                  {isLatest && <i className="log-pick-ldot" aria-hidden="true" />}
                  <span>{formatDateChipLabel(g)}</span>
                </button>
              );
            })}
          </div>
        )}

        {viewFiles.length > 6 && (
          <div className="log-pick-search">
            <input
              className="fs-path-in"
              style={{ width: "100%", height: 26 }}
              autoFocus
              placeholder={`筛选 ${viewDate.slice(5)} 日志…`}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
        )}

        <div className="log-pick-list">
          {filteredFiles.length === 0 ? (
            <div className="pop-empty">无匹配日志文件</div>
          ) : (
            filteredFiles.map((f) => {
              const key = makeLogKey(deviceId, viewDate, f.path);
              const isCur = activeTabKey === key;
              const isOpenTab = openTabKeys.has(key);
              const meta: LogTabMeta = {
                key,
                deviceId,
                date: viewDate,
                name: f.name,
                path: f.path,
                isGz: f.isGz,
              };
              return (
                <div
                  key={f.path}
                  className={`pop-item log-pick-row ${isCur ? "is-on" : ""}`}
                  onClick={() => {
                    setOpen(false);
                    onOpenLog(meta, false);
                  }}
                  title={`${f.path} (${formatBytes(f.size)})`}
                >
                  <span className="log-pick-fname">
                    {isCur ? (
                      <Check className="ic xs" />
                    ) : f.isGz ? (
                      <Archive className="ic xs muted" />
                    ) : f.active ? (
                      <span className="dot ok" style={{ width: 5.5, height: 5.5 }} />
                    ) : (
                      <span
                        className={`dot ${isOpenTab ? "ok" : "idle"}`}
                        style={{ width: 5, height: 5 }}
                      />
                    )}
                    <span className="log-pick-ftext">{f.name}</span>
                  </span>
                  <code className="log-pick-fsize">{formatBytes(f.size)}</code>
                  <button
                    type="button"
                    className="log-pick-split"
                    title="在右侧分屏中打开对比（不切换当前日期）"
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpen(false);
                      onOpenLog(meta, true);
                    }}
                  >
                    <Columns2 className="ic xs" />
                  </button>
                </div>
              );
            })
          )}
        </div>
      </Popover>
    </>
  );
}
