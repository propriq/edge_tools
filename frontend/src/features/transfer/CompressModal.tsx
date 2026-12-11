import { Archive, X } from "lucide-react";
import { ModalDialog } from "../../core/ModalDialog";
import { swapArchiveExtension, type CompressModalState } from "./fileStudioHelpers";

interface CompressModalProps {
  modal: CompressModalState | null;
  onChange: (next: CompressModalState | null) => void;
  onSubmit: () => Promise<void>;
}

export function CompressModal({ modal, onChange, onSubmit }: CompressModalProps) {
  if (!modal) return null;

  return (
    <ModalDialog
      open
      portal
      asForm
      canDismiss={!modal.busy}
      onClose={() => onChange(null)}
      style={{ maxWidth: 440 }}
      ariaLabel="打包压缩"
      onSubmit={(e) => {
        e.preventDefault();
        void onSubmit();
      }}
    >
      <div className="modal-h">
        <h3>
          <Archive className="ic sm" /> 打包压缩
        </h3>
        <button
          type="button"
          className="icon-btn sm"
          disabled={modal.busy}
          onClick={() => onChange(null)}
        >
          <X className="ic sm" />
        </button>
      </div>

      <div className="modal-b">
        <p style={{ margin: 0, fontSize: 12.5, color: "var(--fg-2)", lineHeight: 1.55 }}>
          将 <b>{modal.endpointLabel}</b> 中的 <b>{modal.paths.length}</b> 项内容就地打包到{" "}
          <code className="mono">{modal.dirPath}</code>
        </p>

        {modal.names.length > 0 && (
          <div className="fs-del-list" style={{ maxHeight: 104 }}>
            {modal.names.slice(0, 5).map((n) => (
              <code key={n}>{n}</code>
            ))}
            {modal.names.length > 5 && (
              <span className="muted">… 以及其余 {modal.names.length - 5} 项</span>
            )}
          </div>
        )}

        <div className="field">
          <span>压缩格式</span>
          <div className="fs-fmt-seg">
            <button
              type="button"
              className={`fs-fmt-opt ${modal.format === "tar.gz" ? "is-on" : ""}`}
              disabled={modal.busy}
              onClick={() =>
                onChange({
                  ...modal,
                  format: "tar.gz",
                  archiveName: swapArchiveExtension(modal.archiveName, "tar.gz"),
                })
              }
            >
              <b>.tar.gz</b>
              <em>Linux 通用 · 保留权限</em>
            </button>
            <button
              type="button"
              className={`fs-fmt-opt ${modal.format === "zip" ? "is-on" : ""}`}
              disabled={modal.busy}
              onClick={() =>
                onChange({
                  ...modal,
                  format: "zip",
                  archiveName: swapArchiveExtension(modal.archiveName, "zip"),
                })
              }
            >
              <b>.zip</b>
              <em>跨平台易分享</em>
            </button>
          </div>
        </div>

        <label className="field">
          <span>压缩包文件名</span>
          <input
            autoFocus
            value={modal.archiveName}
            disabled={modal.busy}
            onChange={(e) => onChange({ ...modal, archiveName: e.target.value })}
            placeholder={modal.format === "zip" ? "archive.zip" : "archive.tar.gz"}
          />
        </label>
      </div>

      <div className="modal-f">
        <span className="grow" />
        <button
          type="button"
          className="btn sm"
          disabled={modal.busy}
          onClick={() => onChange(null)}
        >
          取消
        </button>
        <button
          type="submit"
          className="btn sm primary"
          disabled={modal.busy || !modal.archiveName.trim()}
        >
          <Archive className="ic xs" />
          {modal.busy ? "打包中…" : "开始打包"}
        </button>
      </div>
    </ModalDialog>
  );
}
