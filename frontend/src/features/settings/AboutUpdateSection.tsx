import { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FileText,
  FolderOpen,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { writeClipboardText } from "../../core/clipboard";
import { api, isTauriRuntime } from "../../core/ipc";
import {
  buildDebInstallCommand,
  buildDiagnosticsSummary,
  formatInstallActionLabel,
  formatPackageFormatLabel,
  formatUpdateBytes,
  formatUpdateSourceLabel,
  parseReleaseNotes,
  REPO_GITEE_RELEASES_URL,
  REPO_GITHUB_RELEASES_URL,
} from "../../core/updateHelpers";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";

const SOURCE_OPTIONS = [
  { id: "auto", label: "自动" },
  { id: "github", label: "GitHub" },
  { id: "gitee", label: "Gitee" },
  { id: "custom", label: "自定义源" },
] as const;

async function openExternalLink(url: string): Promise<void> {
  if (isTauriRuntime()) {
    await api.openExternalUrl(url);
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export function AboutUpdateSection() {
  const appVersion = useWorkbenchStore((s) => s.appVersion);
  const gitCommit = useWorkbenchStore((s) => s.gitCommit);
  const platform = useWorkbenchStore((s) => s.platform);
  const arch = useWorkbenchStore((s) => s.arch);
  const packageFormat = useWorkbenchStore((s) => s.packageFormat);
  const updaterConfigured = useWorkbenchStore((s) => s.updaterConfigured);
  const renderMode = useWorkbenchStore((s) => s.renderMode);
  const dataDir = useWorkbenchStore((s) => s.dataDir);
  const logDir = useWorkbenchStore((s) => s.logDir);
  const prefs = useWorkbenchStore((s) => s.prefs);
  const updateState = useWorkbenchStore((s) => s.updateState);

  const updatePrefs = useWorkbenchStore((s) => s.updatePrefs);
  const checkForUpdates = useWorkbenchStore((s) => s.checkForUpdates);
  const startUpdateDownload = useWorkbenchStore((s) => s.startUpdateDownload);
  const cancelUpdateDownload = useWorkbenchStore((s) => s.cancelUpdateDownload);
  const openDownloadedUpdate = useWorkbenchStore((s) => s.openDownloadedUpdate);
  const restartToApplyUpdate = useWorkbenchStore((s) => s.restartToApplyUpdate);
  const toast = useWorkbenchStore((s) => s.toast);

  const [customUrlDraft, setCustomUrlDraft] = useState(prefs.updateCustomUrl || "");
  useEffect(() => {
    setCustomUrlDraft(prefs.updateCustomUrl || "");
  }, [prefs.updateCustomUrl]);

  const res = updateState.result;
  const prog = updateState.progress;
  const parsedNotes = useMemo(() => parseReleaseNotes(res?.releaseNotes ?? ""), [res?.releaseNotes]);
  const isBusy = updateState.checking || updateState.downloading;
  const pkgLabel = formatPackageFormatLabel(packageFormat, platform);

  const handlePrimaryUpdateAction = async () => {
    if (!res) return;
    if (res.installMode === "manual") {
      await openExternalLink(res.releaseUrl || REPO_GITEE_RELEASES_URL);
      return;
    }
    await startUpdateDownload();
  };

  const handleSaveCustomUrl = async () => {
    const trimmed = customUrlDraft.trim();
    await updatePrefs({ updateSource: "custom", updateCustomUrl: trimmed });
    if (trimmed) {
      await checkForUpdates({ source: "custom", customUrl: trimmed });
    }
  };

  const handleCopyDiagnostics = async () => {
    const text = buildDiagnosticsSummary({
      appVersion,
      gitCommit,
      platform,
      arch,
      packageFormat,
      renderMode,
    });
    try {
      await writeClipboardText(text);
      toast("已复制环境诊断信息", `Edge Tools v${appVersion} (${gitCommit})`, "ok");
    } catch {
      toast("复制失败", "请重试或手动查看版本信息", "warn");
    }
  };

  const handleCopyDebCmd = async (filePath: string) => {
    const cmd = buildDebInstallCommand(filePath);
    try {
      await writeClipboardText(cmd);
      toast("已复制安装命令", "可在终端直接粘贴执行升级", "ok");
    } catch {
      toast("复制失败", cmd, "warn");
    }
  };

  return (
    <>
      <div className="set-sec">
        <div className="set-sec-h">关于 Edge Tools</div>
        <div className="about-hero">
          <div className="about-hero-main">
            <div className="about-brand-mark" aria-hidden="true">
              ET
            </div>
            <div className="about-hero-info">
              <div className="about-title-row">
                <b>Edge Tools</b>
                <span className="about-ver-pill">v{appVersion}</span>
                {gitCommit && gitCommit !== "dev" && (
                  <code className="about-commit">{gitCommit}</code>
                )}
              </div>
              <div className="about-meta-row">
                <span>
                  {pkgLabel}
                  {arch ? ` · ${arch}` : ""}
                </span>
                {updaterConfigured && (
                  <span className="about-signed-chip">
                    <ShieldCheck className="ic xs" /> 支持签名自更新
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="about-hero-actions">
            {updateState.readyToRestart ? (
              <button
                type="button"
                className="btn sm primary"
                onClick={() => void restartToApplyUpdate()}
              >
                <RotateCw className="ic xs" /> 重启并完成更新
              </button>
            ) : (
              <button
                type="button"
                className="btn sm"
                disabled={isBusy || !isTauriRuntime()}
                onClick={() =>
                  void checkForUpdates({
                    source: prefs.updateSource,
                    customUrl: prefs.updateSource === "custom" ? customUrlDraft : prefs.updateCustomUrl,
                  })
                }
              >
                <RefreshCw className={`ic xs ${updateState.checking ? "spin" : ""}`} />
                {updateState.checking ? "检查中…" : "检查更新"}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Update Status Card */}
      <div className="set-sec">
        <div className="set-sec-h">软件更新</div>
        <div className="about-update-card">
          {updateState.readyToRestart ? (
            <div className="about-status-row is-ok">
              <CheckCircle2 className="ic sm" />
              <div className="about-status-text">
                <b>新版本 v{res?.latestVersion ?? ""} 已安装就绪</b>
                <small>点击重启应用即可切换到新版本（后台连接与终端会自动清理）</small>
              </div>
              <button
                type="button"
                className="btn sm primary"
                onClick={() => void restartToApplyUpdate()}
              >
                <RotateCw className="ic xs" /> 立即重启
              </button>
            </div>
          ) : updateState.downloading && prog ? (
            <div className="about-progress-box">
              <div className="about-progress-head">
                <b>{prog.message || "正在下载更新…"}</b>
                <span className="about-progress-num">
                  {prog.totalBytes
                    ? `${formatUpdateBytes(prog.downloadedBytes)} / ${formatUpdateBytes(prog.totalBytes)}`
                    : formatUpdateBytes(prog.downloadedBytes)}
                  {prog.percent !== null ? ` · ${Math.round(prog.percent)}%` : ""}
                </span>
              </div>
              <div className="about-progress-track">
                <div
                  className="about-progress-fill"
                  style={{ width: `${Math.max(3, Math.min(100, prog.percent ?? 12))}%` }}
                />
              </div>
              <div className="about-progress-foot">
                <small>
                  {res?.installMode === "inApp"
                    ? "下载完成后自动校验 minisign 签名并准备重启安装"
                    : "下载完成后自动校验 SHA-256 完整性"}
                </small>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => void cancelUpdateDownload()}
                >
                  <X className="ic xs" /> 取消
                </button>
              </div>
            </div>
          ) : updateState.downloadedPath ? (
            <div className="about-downloaded-box">
              <div className="about-status-row is-ok">
                <CheckCircle2 className="ic sm" />
                <div className="about-status-text">
                  <b>
                    安装包已下载
                    {updateState.sha256Verified ? "（SHA-256 校验通过）" : ""}
                  </b>
                  <small title={updateState.downloadedPath}>{updateState.downloadedPath}</small>
                </div>
              </div>
              {packageFormat === "linux-deb" && (
                <div className="about-deb-cmd">
                  <code>{buildDebInstallCommand(updateState.downloadedPath)}</code>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => void handleCopyDebCmd(updateState.downloadedPath!)}
                  >
                    <Copy className="ic xs" /> 复制命令
                  </button>
                </div>
              )}
              <div className="about-btn-row">
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => void openDownloadedUpdate(false)}
                >
                  <Download className="ic xs" /> 打开安装包
                </button>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => void openDownloadedUpdate(true)}
                >
                  <FolderOpen className="ic xs" /> 打开所在文件夹
                </button>
              </div>
            </div>
          ) : res?.hasUpdate ? (
            <div className="about-avail-box">
              <div className="about-avail-head">
                <div className="about-avail-title">
                  <Sparkles className="ic sm" />
                  <b>
                    发现新版本 v{res.latestVersion}
                  </b>
                  <span className="about-source-tag">
                    {formatUpdateSourceLabel(res.sourceUsed)}
                  </span>
                  {res.signed && (
                    <span className="about-signed-chip">
                      <ShieldCheck className="ic xs" /> 已签名
                    </span>
                  )}
                </div>
                {res.assetSize ? (
                  <span className="about-size-meta">{formatUpdateBytes(res.assetSize)}</span>
                ) : null}
              </div>

              {parsedNotes.length > 0 && (
                <div className="about-notes" role="region" aria-label="更新说明">
                  {parsedNotes.map((sec, sIdx) => (
                    <div key={sIdx} className="about-notes-sec">
                      {sec.title && <div className="about-notes-title">{sec.title}</div>}
                      <ul className="about-notes-list">
                        {sec.items.map((item, iIdx) => (
                          <li key={iIdx}>
                            {item.label ? (
                              <>
                                <strong className="about-notes-label">{item.label}</strong>：
                                {item.text}
                              </>
                            ) : (
                              item.text
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              )}

              {res.installMode === "debInstaller" && (
                <div className="about-hint-line">
                  Linux .deb 不支持应用内原地覆盖；将为您下载对应 .deb 并校验 SHA-256，完成后可一键复制安装命令。
                </div>
              )}

              <div className="about-btn-row">
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={isBusy}
                  onClick={() => void handlePrimaryUpdateAction()}
                >
                  <Download className="ic xs" /> {formatInstallActionLabel(res.installMode)}
                </button>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => void openExternalLink(res.releaseUrl)}
                >
                  <ExternalLink className="ic xs" /> 发布页
                </button>
              </div>
            </div>
          ) : res ? (
            <div className="about-status-row is-ok">
              <CheckCircle2 className="ic sm" />
              <div className="about-status-text">
                <b>当前已是最新版本 (v{res.currentVersion})</b>
                <small>
                  来源：{formatUpdateSourceLabel(res.sourceUsed)} · 最新版本 v{res.latestVersion}
                </small>
              </div>
              <button
                type="button"
                className="btn sm"
                onClick={() => void openExternalLink(res.releaseUrl)}
              >
                <ExternalLink className="ic xs" /> 更新日志
              </button>
            </div>
          ) : (
            <div className="about-status-row">
              <div className="about-status-text">
                <b>点击「检查更新」获取最新版本</b>
                <small>
                  默认自动检查 GitHub Release 并在不可达时回退 Gitee 镜像；macOS / Windows / Linux AppImage 支持签名应用内更新，Linux .deb 自动回退下载安装包。
                </small>
              </div>
            </div>
          )}

          {!updateState.error && res?.warning && (
            <div className="about-warn-line">{res.warning}</div>
          )}
          {updateState.error && (
            <div className="about-err-line">{updateState.error}</div>
          )}
        </div>
      </div>

      {/* Update Source Preferences */}
      <div className="set-sec">
        <div className="set-sec-h">更新源与检查策略</div>

        <div className="set-row">
          <div className="set-row-info">
            <b>自动检查更新</b>
            <small>启动后与后台定时静默检查，发现新版本时在顶栏与右下角展示非阻塞更新提示</small>
          </div>
          <button
            type="button"
            className={`switch ${prefs.updateAutoCheck !== false ? "is-on" : ""}`}
            onClick={() => void updatePrefs({ updateAutoCheck: prefs.updateAutoCheck === false })}
            aria-label="启动时静默检查更新"
          >
            <i />
          </button>
        </div>

        <div className="set-row">
          <div className="set-row-info">
            <b>更新源</b>
            <small>公网环境推荐「自动」，内网隔离环境可切至局域网自定义 latest.json</small>
          </div>
          <div className="seg">
            {SOURCE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={(prefs.updateSource || "auto") === opt.id ? "is-on" : ""}
                onClick={() => {
                  void updatePrefs({ updateSource: opt.id });
                  if (opt.id !== "custom") {
                    void checkForUpdates({ source: opt.id });
                  }
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {(prefs.updateSource || "auto") === "custom" && (
          <div className="about-custom-url">
            <input
              type="text"
              value={customUrlDraft}
              onChange={(e) => setCustomUrlDraft(e.target.value)}
              placeholder="例如 http://192.168.1.10:8080/latest.json"
            />
            <button
              type="button"
              className="btn sm"
              disabled={isBusy}
              onClick={() => void handleSaveCustomUrl()}
            >
              保存并检查
            </button>
          </div>
        )}
      </div>

      {/* Environment & Diagnostics */}
      <div className="set-sec">
        <div className="set-sec-h">运行环境与排障</div>
        <div className="about-diag-card">
          <div className="about-diag-grid">
            <div className="about-diag-row">
              <span>渲染后端</span>
              <b>{renderMode || "原生 WebView"}</b>
            </div>
            {dataDir && (
              <div className="about-diag-row">
                <span>数据目录</span>
                <code title={dataDir}>{dataDir}</code>
              </div>
            )}
            {logDir && (
              <div className="about-diag-row">
                <span>诊断日志</span>
                <code title={logDir}>{logDir}</code>
              </div>
            )}
          </div>
          <div className="about-btn-row">
            <button
              type="button"
              className="btn sm"
              onClick={() => void handleCopyDiagnostics()}
            >
              <Copy className="ic xs" /> 复制诊断信息
            </button>
            {isTauriRuntime() && (
              <>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => void api.openLogDirectory()}
                >
                  <FileText className="ic xs" /> 日志目录
                </button>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => void api.openDataDirectory()}
                >
                  <FolderOpen className="ic xs" /> 数据目录
                </button>
              </>
            )}
            <button
              type="button"
              className="btn sm"
              onClick={() => void openExternalLink(REPO_GITEE_RELEASES_URL)}
            >
              <ExternalLink className="ic xs" /> Gitee
            </button>
            <button
              type="button"
              className="btn sm"
              onClick={() => void openExternalLink(REPO_GITHUB_RELEASES_URL)}
            >
              <ExternalLink className="ic xs" /> GitHub
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
