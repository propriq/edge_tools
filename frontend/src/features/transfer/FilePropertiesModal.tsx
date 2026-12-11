import { useEffect, useState } from "react";
import {
  Check,
  Copy,
  FileCode,
  FileText,
  Folder,
  HardDrive,
  Hash,
  Link2,
  Shield,
  Terminal,
  X,
} from "lucide-react";
import { writeClipboardText } from "../../core/clipboard";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import { ModalDialog } from "../../core/ModalDialog";
import { formatBytes } from "../../core/runtimeHelpers";
import type { DirSizeInfo, FileSha256Info, FileStatInfo } from "../../core/types";
import {
  formatFullMtime,
  formatModeOctal,
  formatModeSymbolic,
  makeEndpoint,
  parseOctalMode,
  type PropertiesModalState,
} from "./fileStudioHelpers";

interface FilePropertiesModalProps {
  modal: PropertiesModalState | null;
  onClose: () => void;
  onPermissionsSaved: (
    side: PropertiesModalState["side"],
    endpointKey: string,
    dirPath: string,
    entryPath: string,
    mode: number,
  ) => Promise<void>;
  onToast: (title: string, detail?: string, tone?: "info" | "ok" | "warn") => void;
}

const PERM_GROUPS = [
  { label: "所有者", shift: 6 },
  { label: "所属组", shift: 3 },
  { label: "其他", shift: 0 },
] as const;

const PERM_BITS = [
  { label: "读 r", mask: 4 },
  { label: "写 w", mask: 2 },
  { label: "执行 x", mask: 1 },
] as const;

export function FilePropertiesModal({
  modal,
  onClose,
  onPermissionsSaved,
  onToast,
}: FilePropertiesModalProps) {
  const [stat, setStat] = useState<FileStatInfo | null>(null);
  const [loadingStat, setLoadingStat] = useState(false);

  const [mode, setMode] = useState<number>(0);
  const [octalDraft, setOctalDraft] = useState<string>("644");
  const [recursive, setRecursive] = useState(false);
  const [savingMode, setSavingMode] = useState(false);

  const [dirSize, setDirSize] = useState<DirSizeInfo | null>(null);
  const [sizing, setSizing] = useState(false);

  const [shaInfo, setShaInfo] = useState<FileSha256Info | null>(null);
  const [hashing, setHashing] = useState(false);

  useEffect(() => {
    if (!modal) return;
    let cancelled = false;
    const initialMode = modal.entry.mode & 0o7777;
    setStat({
      path: modal.entry.path,
      name: modal.entry.name,
      isDir: modal.entry.isDir,
      isSymlink: modal.entry.isSymlink,
      symlinkTarget: null,
      size: modal.entry.size,
      mtime: modal.entry.mtime,
      mode: initialMode,
      owner: null,
      group: null,
    });
    setMode(initialMode);
    setOctalDraft(formatModeOctal(initialMode));
    setRecursive(false);
    setSavingMode(false);
    setDirSize(null);
    setSizing(false);
    setShaInfo(null);
    setHashing(false);

    if (!isTauriRuntime()) return;
    setLoadingStat(true);
    void api
      .statPath(makeEndpoint(modal.endpointKey), modal.entry.path)
      .then((info) => {
        if (cancelled) return;
        setStat(info);
        const m = info.mode & 0o7777;
        setMode(m);
        setOctalDraft(formatModeOctal(m));
      })
      .catch(() => {
        // Fallback to cached listing entry fields silently
      })
      .finally(() => {
        if (!cancelled) setLoadingStat(false);
      });

    return () => {
      cancelled = true;
    };
  }, [modal]);

  if (!modal || !stat) return null;

  const baseMode = stat.mode & 0o7777;
  const modeChanged = mode !== baseMode || recursive;
  const isExecutable = (mode & 0o111) !== 0;

  const applyMode = (next: number) => {
    const clean = next & 0o7777;
    setMode(clean);
    setOctalDraft(formatModeOctal(clean));
  };

  const toggleBit = (bit: number) => {
    applyMode(mode ^ bit);
  };

  const copyText = (label: string, text: string) => {
    void writeClipboardText(text)
      .then(() => onToast(`已复制${label}`, text, "ok"))
      .catch(() => onToast("复制失败", "剪贴板权限受限", "warn"));
  };

  const handleComputeDirSize = async () => {
    if (sizing) return;
    setSizing(true);
    try {
      const info = await api.dirSize(makeEndpoint(modal.endpointKey), stat.path);
      setDirSize(info);
    } catch (err) {
      onToast("计算目录大小失败", extractErrorMessage(err), "warn");
    } finally {
      setSizing(false);
    }
  };

  const handleComputeSha256 = async () => {
    if (hashing) return;
    setHashing(true);
    try {
      const info = await api.sha256File(makeEndpoint(modal.endpointKey), stat.path);
      setShaInfo(info);
    } catch (err) {
      onToast("计算 SHA-256 失败", extractErrorMessage(err), "warn");
    } finally {
      setHashing(false);
    }
  };

  const handleSavePermissions = async () => {
    if (savingMode) return;
    const parsed = parseOctalMode(octalDraft);
    const targetMode = parsed ?? mode;
    setSavingMode(true);
    try {
      const applied = await api.chmodPath(
        makeEndpoint(modal.endpointKey),
        stat.path,
        targetMode,
        stat.isDir && recursive,
      );
      setStat((prev) => (prev ? { ...prev, mode: applied } : prev));
      applyMode(applied);
      setRecursive(false);
      await onPermissionsSaved(
        modal.side,
        modal.endpointKey,
        modal.dirPath,
        stat.path,
        applied,
      );
      onToast(
        "权限已更新",
        `${stat.name} → ${formatModeOctal(applied)} (${formatModeSymbolic(applied)})`,
        "ok",
      );
    } catch (err) {
      onToast("修改权限失败", extractErrorMessage(err), "warn");
    } finally {
      setSavingMode(false);
    }
  };

  return (
    <ModalDialog
      open
      portal
      canDismiss={!savingMode}
      onClose={onClose}
      style={{ maxWidth: 480 }}
      ariaLabel={`属性与权限 · ${stat.name}`}
    >
      <div className="modal-h">
        <h3>
          <Shield className="ic sm" /> 属性与权限
        </h3>
        <button
          type="button"
          className="icon-btn sm"
          disabled={savingMode}
          onClick={onClose}
        >
          <X className="ic sm" />
        </button>
      </div>

      <div className="modal-b">
        <div className="fs-prop-hero">
          <div className="fs-prop-ic">
            {stat.isDir ? (
              <Folder className="ic" />
            ) : modal.entry.editable ? (
              <FileCode className="ic" />
            ) : (
              <FileText className="ic" />
            )}
          </div>
          <div className="fs-prop-head">
            <b title={stat.name}>{stat.name}</b>
            <div className="fs-prop-badges">
              <span className="fs-prop-badge">{modal.endpointLabel}</span>
              <span className="fs-prop-badge">
                {stat.isDir ? "文件夹" : "文件"}
              </span>
              {stat.isSymlink && (
                <span className="fs-prop-badge is-link">
                  <Link2 className="ic xs" /> 软链接
                </span>
              )}
              {loadingStat && <span className="spinner" />}
            </div>
          </div>
        </div>

        <div className="fs-prop-grid">
          <div className="fs-prop-row">
            <span className="fs-prop-k">路径</span>
            <div className="fs-prop-v mono">
              <span className="fs-prop-val" title={stat.path}>
                {stat.path}
              </span>
              <button
                type="button"
                className="mini"
                title="复制路径"
                onClick={() => copyText("路径", stat.path)}
              >
                <Copy className="ic xs" />
              </button>
            </div>
          </div>

          {stat.isSymlink && (
            <div className="fs-prop-row">
              <span className="fs-prop-k">指向目标</span>
              <div className="fs-prop-v mono">
                <span className="fs-prop-val" title={stat.symlinkTarget || undefined}>
                  {stat.symlinkTarget || "（解析中…）"}
                </span>
                {stat.symlinkTarget && (
                  <button
                    type="button"
                    className="mini"
                    title="复制软链目标"
                    onClick={() => copyText("软链目标", stat.symlinkTarget!)}
                  >
                    <Copy className="ic xs" />
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="fs-prop-row">
            <span className="fs-prop-k">大小</span>
            <div className="fs-prop-v">
              {stat.isDir ? (
                dirSize ? (
                  <span className="mono">
                    {formatBytes(dirSize.bytes)}
                    {dirSize.items !== null ? ` · ${dirSize.items.toLocaleString()} 项` : ""}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="btn xs soft"
                    disabled={sizing}
                    onClick={() => void handleComputeDirSize()}
                  >
                    <HardDrive className="ic xs" />
                    {sizing ? "统计中…" : "按需计算目录占用"}
                  </button>
                )
              ) : (
                <span className="mono">
                  {formatBytes(stat.size)}
                  <em className="fs-prop-sub"> ({stat.size.toLocaleString()} B)</em>
                </span>
              )}
            </div>
          </div>

          <div className="fs-prop-row">
            <span className="fs-prop-k">修改时间</span>
            <div className="fs-prop-v mono">{formatFullMtime(stat.mtime) || "--"}</div>
          </div>

          {(stat.owner || stat.group) && (
            <div className="fs-prop-row">
              <span className="fs-prop-k">属主</span>
              <div className="fs-prop-v mono">
                {stat.owner || "-"} : {stat.group || "-"}
              </div>
            </div>
          )}

          {!stat.isDir && (
            <div className="fs-prop-row">
              <span className="fs-prop-k">SHA-256</span>
              <div className="fs-prop-v">
                {shaInfo ? (
                  <>
                    <code className="fs-prop-sha" title={shaInfo.sha256}>
                      {shaInfo.sha256}
                    </code>
                    <button
                      type="button"
                      className="mini"
                      title="复制 SHA-256"
                      onClick={() => copyText(" SHA-256", shaInfo.sha256)}
                    >
                      <Copy className="ic xs" />
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn xs soft"
                    disabled={hashing}
                    onClick={() => void handleComputeSha256()}
                  >
                    <Hash className="ic xs" />
                    {hashing ? "计算中…" : "计算 SHA-256 校验和"}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="fs-chmod-box">
          <div className="fs-chmod-head">
            <span className="fs-chmod-title">
              Unix 权限
              <code className="fs-chmod-sym">{formatModeSymbolic(mode)}</code>
            </span>
            <div className="fs-chmod-quick">
              <button
                type="button"
                className={`btn xs ${isExecutable ? "soft" : ""}`}
                title="快速添加可执行权限 (chmod +x)"
                onClick={() => applyMode(isExecutable ? mode & ~0o111 : mode | 0o111)}
              >
                <Terminal className="ic xs" />
                {isExecutable ? "取消 +x" : "一键 +x"}
              </button>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => applyMode(0o644)}
              >
                644
              </button>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => applyMode(0o755)}
              >
                755
              </button>
              <input
                className="fs-chmod-oct"
                value={octalDraft}
                maxLength={4}
                aria-label="八进制权限"
                onChange={(e) => {
                  const val = e.target.value.replace(/[^0-7]/g, "").slice(0, 4);
                  setOctalDraft(val);
                  const parsed = parseOctalMode(val);
                  if (parsed !== null) setMode(parsed);
                }}
              />
            </div>
          </div>

          <div className="fs-chmod-matrix">
            {PERM_GROUPS.map((grp) => (
              <div key={grp.label} className="fs-chmod-col">
                <span className="fs-chmod-col-lbl">{grp.label}</span>
                <div className="fs-chmod-bits">
                  {PERM_BITS.map((b) => {
                    const bit = b.mask << grp.shift;
                    const on = (mode & bit) !== 0;
                    return (
                      <label key={b.label} className={`fs-chmod-bit ${on ? "is-on" : ""}`}>
                        <input
                          type="checkbox"
                          checked={on}
                          onChange={() => toggleBit(bit)}
                        />
                        <span>{b.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>

          {stat.isDir && (
            <label className="fs-chmod-rec">
              <input
                type="checkbox"
                checked={recursive}
                onChange={(e) => setRecursive(e.target.checked)}
              />
              <span>递归应用到目录内所有子项（chmod -R）</span>
            </label>
          )}
        </div>
      </div>

      <div className="modal-f">
        <span className="grow" />
        <button
          type="button"
          className="btn sm"
          disabled={savingMode}
          onClick={onClose}
        >
          关闭
        </button>
        <button
          type="button"
          className="btn sm primary"
          disabled={savingMode || !modeChanged || parseOctalMode(octalDraft) === null}
          onClick={() => void handleSavePermissions()}
        >
          <Check className="ic xs" />
          {savingMode ? "应用中…" : "应用权限"}
        </button>
      </div>
    </ModalDialog>
  );
}
