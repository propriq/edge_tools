import { Download, ExternalLink, FileCode2, ShieldAlert } from "lucide-react";
import { FileTypeIcon } from "../../../core/FileTypeIcon";
import { formatBytes } from "../../../core/runtimeHelpers";
import type { PreviewInspectResult } from "../../../core/types";
import { formatFullMtime } from "../../transfer/fileStudioHelpers";
import { formatLinkBadge } from "../previewHelpers";

export interface UnsupportedCardProps {
  inspect: PreviewInspectResult;
  mode: "unsupported" | "bandwidth-guard";
  openingExternal: boolean;
  onConfirmLoad?: () => void;
  onOpenExternal: () => void;
  onTransferToOther?: () => void;
  transferLabel?: string;
  onOpenEditor?: () => void;
}

export function UnsupportedCard({
  inspect,
  mode,
  openingExternal,
  onConfirmLoad,
  onOpenExternal,
  onTransferToOther,
  transferLabel,
  onOpenEditor,
}: UnsupportedCardProps) {
  const isGuard = mode === "bandwidth-guard";
  const permOctal = (inspect.mode & 0o7777).toString(8).padStart(3, "0");

  return (
    <div className="ql-info-stage">
      <div className="ql-info-card">
        <div className={`ql-info-icon ${isGuard ? "is-guard" : ""}`}>
          {isGuard ? (
            <ShieldAlert className="fti-svg-lg" />
          ) : (
            <FileTypeIcon name={inspect.name} size="lg" />
          )}
        </div>

        <h3 className="ql-info-title" title={inspect.path}>
          {inspect.name}
        </h3>

        <div className="ql-info-meta">
          <span>{formatBytes(inspect.size)}</span>
          <span>·</span>
          <span>{inspect.formatBadge}</span>
          <span>·</span>
          <span>{formatLinkBadge(inspect.linkInfo, inspect.cached)}</span>
        </div>

        {inspect.magicSummary && (
          <div className="ql-info-magic">{inspect.magicSummary}</div>
        )}

        <p className="ql-info-reason">
          {isGuard ? (
            <>
              为保护{inspect.linkInfo.isMultihop ? "多跳跳板机 / 公网" : "远端"}流量，超过{" "}
              <b>{formatBytes(inspect.guardBytes)}</b> 的完整预览文件默认不自动拉取。
              <br />
              本次加载约消耗 <b>{formatBytes(inspect.size)}</b>，完成后将自动缓存供本次会话零流量复用。
            </>
          ) : (
            inspect.unsupportedReason ||
            "此文件格式暂不支持内置可视化预览，可直接调用本机默认应用临时打开或转存。"
          )}
        </p>

        <div className="ql-info-facts">
          <span>修改时间：{formatFullMtime(inspect.mtime) || "--"}</span>
          <span>权限：{permOctal}</span>
        </div>

        <div className="ql-info-actions">
          {isGuard && onConfirmLoad && (
            <button type="button" className="btn primary sm" onClick={onConfirmLoad}>
              加载预览（{formatBytes(inspect.size)}）
            </button>
          )}

          <button
            type="button"
            className={`btn sm ${isGuard ? "soft" : "primary"}`}
            disabled={openingExternal}
            onClick={onOpenExternal}
          >
            <ExternalLink className="ic xs" />
            <span>
              {openingExternal
                ? "正在准备缓存…"
                : inspect.linkInfo.isLocal || inspect.cached
                  ? "用本机应用打开"
                  : `用本机应用打开（${formatBytes(inspect.size)}）`}
            </span>
          </button>

          {onTransferToOther && (
            <button type="button" className="btn sm soft" onClick={onTransferToOther}>
              <Download className="ic xs" />
              <span>{transferLabel || "转存"}</span>
            </button>
          )}

          {!isGuard && inspect.canOpenAsText && onOpenEditor && (
            <button type="button" className="btn sm soft" onClick={onOpenEditor}>
              <FileCode2 className="ic xs" />
              <span>按文本查看</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
