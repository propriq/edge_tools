import { memo, useMemo } from "react";
import {
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  FolderOpen,
  RotateCw,
  ShieldCheck,
  X,
} from "lucide-react";
import { api, isTauriRuntime } from "../../core/ipc";
import {
  extractReleaseSummaryItems,
  formatInstallActionLabel,
  formatUpdateBytes,
  formatUpdateSourceLabel,
  REPO_GITEE_RELEASES_URL,
} from "../../core/updateHelpers";
import { usePresence } from "../../core/usePresence";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";

async function openExternalLink(url: string): Promise<void> {
  if (isTauriRuntime()) {
    await api.openExternalUrl(url);
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export const UpdateBanner = memo(function UpdateBanner() {
  const updateState = useWorkbenchStore((s) => s.updateState);
  const startUpdateDownload = useWorkbenchStore((s) => s.startUpdateDownload);
  const cancelUpdateDownload = useWorkbenchStore((s) => s.cancelUpdateDownload);
  const openDownloadedUpdate = useWorkbenchStore((s) => s.openDownloadedUpdate);
  const restartToApplyUpdate = useWorkbenchStore((s) => s.restartToApplyUpdate);
  const closeUpdatePrompt = useWorkbenchStore((s) => s.closeUpdatePrompt);
  const skipUpdateVersion = useWorkbenchStore((s) => s.skipUpdateVersion);
  const setSettingsOpen = useWorkbenchStore((s) => s.setSettingsOpen);

  const res = updateState.result;
  const prog = updateState.progress;
  const hasActionable = Boolean(
    res?.hasUpdate ||
      updateState.downloading ||
      updateState.readyToRestart ||
      updateState.downloadedPath,
  );
  const open = updateState.promptOpen && hasActionable;
  const presence = usePresence(open, 170);

  const summaryItems = useMemo(
    () => extractReleaseSummaryItems(res?.releaseNotes ?? "", 4),
    [res?.releaseNotes],
  );

  if (!presence.mounted) return null;

  const handlePrimaryAction = async () => {
    if (updateState.readyToRestart) {
      await restartToApplyUpdate();
      return;
    }
    if (updateState.downloadedPath) {
      await openDownloadedUpdate(false);
      return;
    }
    if (!res) return;
    if (res.installMode === "manual") {
      await openExternalLink(res.releaseUrl || REPO_GITEE_RELEASES_URL);
      return;
    }
    await startUpdateDownload();
  };

  const openDetails = () => {
    setSettingsOpen(true, "about");
  };

  const isReady = updateState.readyToRestart || Boolean(updateState.downloadedPath);
  const isDownloading = updateState.downloading && Boolean(prog);

  return (
    <section
      className={`upd-card ${presence.className} ${isReady ? "is-ready" : ""}`}
      role="status"
      aria-live="polite"
      aria-label="软件更新提示"
    >
      <div className="upd-card-head">
        <div className="upd-card-title">
          {isReady ? (
            <CheckCircle2 className="ic sm upd-ic-ok" />
          ) : isDownloading ? (
            <Download className="ic sm upd-ic-accent" />
          ) : (
            <ArrowUpCircle className="ic sm upd-ic-accent" />
          )}
          <div className="upd-card-heading">
            <b>
              {updateState.readyToRestart
                ? `新版本 v${res?.latestVersion ?? ""} 已就绪`
                : updateState.downloadedPath
                  ? `安装包 v${res?.latestVersion ?? ""} 已下载`
                  : isDownloading
                    ? `正在更新至 v${res?.latestVersion ?? ""}`
                    : `发现新版本 v${res?.latestVersion ?? ""}`}
            </b>
            {res && (
              <span className="upd-card-meta">
                v{res.currentVersion} → v{res.latestVersion}
                {" · "}
                {formatUpdateSourceLabel(res.sourceUsed)}
                {res.assetSize ? ` · ${formatUpdateBytes(res.assetSize)}` : ""}
              </span>
            )}
          </div>
        </div>

        <button
          type="button"
          className="upd-card-close"
          onClick={closeUpdatePrompt}
          title="稍后提醒（顶栏仍保留更新入口）"
          aria-label="稍后提醒"
        >
          <X className="ic xs" />
        </button>
      </div>

      {updateState.readyToRestart ? (
        <p className="upd-card-desc">
          更新包已通过签名校验并完成替换，重启应用即可生效（后台连接与终端会自动清理）。
        </p>
      ) : isDownloading && prog ? (
        <div className="upd-card-prog">
          <div className="upd-card-prog-row">
            <span>{prog.message || "正在下载更新…"}</span>
            <span className="upd-card-prog-num">
              {prog.totalBytes
                ? `${formatUpdateBytes(prog.downloadedBytes)} / ${formatUpdateBytes(prog.totalBytes)}`
                : formatUpdateBytes(prog.downloadedBytes)}
              {prog.percent !== null ? ` · ${Math.round(prog.percent)}%` : ""}
            </span>
          </div>
          <div className="upd-card-track">
            <div
              className="upd-card-fill"
              style={{ width: `${Math.max(4, Math.min(100, prog.percent ?? 12))}%` }}
            />
          </div>
        </div>
      ) : updateState.downloadedPath ? (
        <p className="upd-card-desc">
          安装包已保存至本地{updateState.sha256Verified ? "（SHA-256 校验通过）" : ""}，点击下方可直接打开安装。
        </p>
      ) : summaryItems.length > 0 ? (
        <ul className="upd-card-notes">
          {summaryItems.map((item, i) => (
            <li key={i}>
              {item.label ? (
                <>
                  <strong className="upd-card-note-label">{item.label}</strong>：{item.text}
                </>
              ) : (
                item.text
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="upd-card-desc">
          包含最新功能改进与稳定性修复，建议尽快更新。
        </p>
      )}

      {updateState.error && (
        <div className="upd-card-err">{updateState.error}</div>
      )}

      <div className="upd-card-foot">
        <div className="upd-card-actions">
          {updateState.readyToRestart ? (
            <button
              type="button"
              className="btn xs primary"
              onClick={() => void handlePrimaryAction()}
            >
              <RotateCw className="ic xs" /> 立即重启
            </button>
          ) : isDownloading ? (
            <button
              type="button"
              className="btn xs"
              onClick={() => void cancelUpdateDownload()}
            >
              <X className="ic xs" /> 取消下载
            </button>
          ) : updateState.downloadedPath ? (
            <>
              <button
                type="button"
                className="btn xs primary"
                onClick={() => void openDownloadedUpdate(false)}
              >
                <Download className="ic xs" /> 打开安装包
              </button>
              <button
                type="button"
                className="btn xs"
                onClick={() => void openDownloadedUpdate(true)}
              >
                <FolderOpen className="ic xs" /> 目录
              </button>
            </>
          ) : res ? (
            <button
              type="button"
              className="btn xs primary"
              onClick={() => void handlePrimaryAction()}
            >
              {res.installMode === "manual" ? (
                <ExternalLink className="ic xs" />
              ) : (
                <Download className="ic xs" />
              )}
              {res.installMode === "inApp"
                ? "立即更新"
                : formatInstallActionLabel(res.installMode)}
            </button>
          ) : null}

          <button type="button" className="btn xs ghost" onClick={openDetails}>
            查看详情
          </button>
        </div>

        {!updateState.readyToRestart &&
          !isDownloading &&
          !updateState.downloadedPath &&
          res?.latestVersion && (
            <div className="upd-card-right">
              <button
                type="button"
                className="upd-card-skip"
                onClick={() => skipUpdateVersion(res.latestVersion)}
                title="忽略当前版本弹窗提醒，下个版本发布时自动恢复"
              >
                忽略此版本
              </button>
              {res.signed && (
                <span className="upd-card-sign" title="已通过 minisign 签名校验">
                  <ShieldCheck className="ic xs" />
                </span>
              )}
            </div>
          )}
      </div>
    </section>
  );
});
