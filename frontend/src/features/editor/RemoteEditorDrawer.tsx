import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  FileCode,
  GitCompare,
  Maximize2,
  Minimize2,
  Save,
  Shield,
  WrapText,
  X,
} from "lucide-react";
import { diffLines, validateSyntax } from "../../core/diff";
import { api, extractErrorMessage, isTauriRuntime } from "../../core/ipc";
import { usePresence } from "../../core/usePresence";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { DeviceSelect } from "../devices/DeviceSelect";
import { CodeMirrorEditor } from "./CodeMirrorEditor";

export function RemoteEditorDrawer() {
  const target = useWorkbenchStore((s) => s.editorTarget);
  const setTarget = useWorkbenchStore((s) => s.setEditorTarget);
  const devices = useWorkbenchStore((s) => s.devices);
  const fontSize = useWorkbenchStore((s) => s.prefs.fontSize);
  const defaultWrap = useWorkbenchStore((s) => s.prefs.defaultWrap);
  const toast = useWorkbenchStore((s) => s.toast);

  const [original, setOriginal] = useState("");
  const [content, setContent] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const [wrap, setWrap] = useState(defaultWrap);
  const [mode, setMode] = useState<"edit" | "diff" | "peer">("edit");
  const [peerDeviceId, setPeerDeviceId] = useState<string>("");
  const [peerContent, setPeerContent] = useState<string>("");
  const [peerLoading, setPeerLoading] = useState(false);
  const [useSudo, setUseSudo] = useState(false);
  const [sudoPassword, setSudoPassword] = useState("");
  const lastTargetRef = useRef(target);
  if (target) lastTargetRef.current = target;
  const presence = usePresence(Boolean(target), 210);
  const viewTarget = target || lastTargetRef.current;

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setMode("edit");
    setUseSudo(false);
    setSudoPassword("");
    setPeerContent("");

    const load = async () => {
      if (!isTauriRuntime()) {
        setOriginal("# 浏览器预览模式\n");
        setContent("# 浏览器预览模式\n");
        setLoading(false);
        return;
      }
      try {
        const res = await api.readText(target.endpoint, target.path);
        if (!cancelled) {
          setOriginal(res.content);
          setContent(res.content);
          setLoading(false);
        }
      } catch (err) {
        if (!cancelled) {
          setError(extractErrorMessage(err));
          setLoading(false);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [target]);

  const dirty = content !== original;
  const syntax = useMemo(
    () => (target ? validateSyntax(target.path, content) : { ok: true, message: "" }),
    [target, content],
  );
  const selfDiff = useMemo(
    () => (mode === "diff" ? diffLines(original, content) : []),
    [mode, original, content],
  );
  const peerDiff = useMemo(
    () => (mode === "peer" ? diffLines(peerContent, content) : []),
    [mode, peerContent, content],
  );

  const handleSave = async () => {
    if (!target || !isTauriRuntime()) return;
    setSaving(true);
    try {
      const saved = await api.saveText(
        target.endpoint,
        target.path,
        content,
        useSudo,
        useSudo ? sudoPassword : undefined,
      );
      setOriginal(saved.content);
      setContent(saved.content);
      toast("文件已原子保存", `${target.deviceName}: ${target.path}`, "ok");
    } catch (err) {
      const msg = extractErrorMessage(err);
      if (msg.includes("sudo") || msg.includes("无权")) {
        setUseSudo(true);
      }
      toast("保存失败", msg, "warn");
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (dirty && !saving) void handleSave();
      } else if (e.key === "Escape") {
        // If CodeMirror's inline find/replace panel is open, let Esc close that panel first
        if (document.querySelector(".cm-search")) return;
        setTarget(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!presence.mounted || !viewTarget) return null;

  const lineCount = content.split("\n").length;
  const peerCandidates = devices.filter(
    (d) =>
      viewTarget.endpoint.kind !== "device" || d.id !== viewTarget.endpoint.deviceId,
  );

  const loadPeerFile = async (devId: string) => {
    setPeerDeviceId(devId);
    if (!devId || !isTauriRuntime()) return;
    setPeerLoading(true);
    try {
      const res = await api.readText({ kind: "device", deviceId: devId }, viewTarget.path);
      setPeerContent(res.content);
    } catch (err) {
      setPeerContent("");
      toast("读取对照设备文件失败", extractErrorMessage(err), "warn");
    } finally {
      setPeerLoading(false);
    }
  };

  return (
    <div
      className={`ed-backdrop ${presence.className}`}
      style={presence.exiting ? { pointerEvents: "none" } : undefined}
    >
      <div className={`ed-drawer ${full ? "is-full" : ""}`}>
        <div className="ed-head">
          <div className="ed-title">
            <FileCode className="ic sm" />
            <b style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {viewTarget.path.split("/").pop()}
            </b>
            <span className="tag info">{viewTarget.deviceName}</span>
            {dirty && <span className="ed-dirty">● 未保存</span>}
          </div>

          <div className="ed-actions">
            <div className="seg">
              <button
                className={mode === "edit" ? "is-on" : ""}
                onClick={() => setMode("edit")}
              >
                编辑
              </button>
              <button
                className={mode === "diff" ? "is-on" : ""}
                onClick={() => setMode("diff")}
              >
                修改对比
              </button>
              {viewTarget.endpoint.kind === "device" && peerCandidates.length > 0 && (
                <button
                  className={mode === "peer" ? "is-on" : ""}
                  onClick={() => {
                    setMode("peer");
                    if (!peerDeviceId && peerCandidates[0]) {
                      void loadPeerFile(peerCandidates[0].id);
                    }
                  }}
                >
                  <GitCompare className="ic xs" style={{ marginRight: 4 }} />
                  跨机对比
                </button>
              )}
            </div>

            <button
              className={`icon-btn sm ${wrap ? "is-on" : ""}`}
              onClick={() => setWrap((v) => !v)}
              title={wrap ? "切换为横向滚动（长行不折行）" : "切换为自动换行"}
            >
              <WrapText className="ic xs" />
            </button>
            <button
              className="icon-btn sm"
              onClick={() => setFull((v) => !v)}
              title={full ? "恢复侧边抽屉" : "全屏编辑"}
            >
              {full ? <Minimize2 className="ic xs" /> : <Maximize2 className="ic xs" />}
            </button>
            <button
              className="icon-btn sm"
              onClick={() => setTarget(null)}
              title="关闭编辑器 (Esc)"
            >
              <X className="ic sm" />
            </button>
          </div>
        </div>

        <div className="ed-sub">
          <code>{viewTarget.path}</code>
          <span className="grow" />
          <span className="small muted">{lineCount} 行 · ⌘F 查找替换</span>
          <span className={`ed-status ${syntax.ok ? "ok" : "err"}`}>
            {syntax.ok && <Check className="ic xs" />}
            {syntax.message}
          </span>
        </div>

        <div className="ed-body">
          {loading ? (
            <div className="empty-stage">
              <span className="spinner" />
              <span>正在读取文件内容…</span>
            </div>
          ) : error ? (
            <div className="empty-stage">
              <h3>无法打开文件</h3>
              <p>{error}</p>
            </div>
          ) : mode === "edit" ? (
            <div className="ed-code">
              <CodeMirrorEditor
                value={content}
                filePath={viewTarget.path}
                wrap={wrap}
                fontSize={Math.max(12, fontSize)}
                onChange={setContent}
              />
            </div>
          ) : mode === "diff" ? (
            <>
              <div className="ed-diff-head">
                <span>当前编辑内容与设备上保存版本的差异（仅展示变更对比）</span>
              </div>
              <div className="ed-diff">
                {selfDiff.map((line, i) => (
                  <div
                    key={i}
                    className={`dl ${
                      line.kind === "add"
                        ? "dl-add"
                        : line.kind === "del"
                          ? "dl-del"
                          : ""
                    }`}
                  >
                    <span className="dl-n">{line.oldLine ?? ""}</span>
                    <span className="dl-n">{line.newLine ?? ""}</span>
                    <span className="dl-s">
                      {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                    </span>
                    <span>{line.text}</span>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <>
              <div className="ed-diff-head">
                <span>对照设备：</span>
                <div style={{ width: 210 }}>
                  <DeviceSelect
                    value={peerDeviceId}
                    onChange={(nextId) => void loadPeerFile(nextId)}
                    devices={peerCandidates}
                    compact
                    zIndex={95}
                    width={276}
                  />
                </div>
                {peerLoading && <span className="spinner" />}
              </div>
              <div className="ed-diff">
                {peerDiff.map((line, i) => (
                  <div
                    key={i}
                    className={`dl ${
                      line.kind === "add"
                        ? "dl-add"
                        : line.kind === "del"
                          ? "dl-del"
                          : ""
                    }`}
                  >
                    <span className="dl-n">{line.oldLine ?? ""}</span>
                    <span className="dl-n">{line.newLine ?? ""}</span>
                    <span className="dl-s">
                      {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                    </span>
                    <span>{line.text}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        <div className="ed-foot">
          {viewTarget.endpoint.kind === "device" && (
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                fontSize: 12,
                color: "var(--fg-2)",
              }}
            >
              <input
                type="checkbox"
                checked={useSudo}
                onChange={(e) => setUseSudo(e.target.checked)}
              />
              <Shield className="ic xs" />
              <span>sudo 提权保存</span>
            </label>
          )}

          {useSudo && (
            <input
              type="password"
              value={sudoPassword}
              onChange={(e) => setSudoPassword(e.target.value)}
              placeholder="输入 sudo 密码…"
              style={{
                height: 26,
                width: 150,
                padding: "0 8px",
                borderRadius: 6,
                border: "1px solid var(--line-strong)",
                background: "var(--bg-surface)",
                fontSize: 12,
              }}
            />
          )}

          <span className="grow" />
          <button
            className="btn sm"
            disabled={!dirty}
            onClick={() => setContent(original)}
          >
            撤销更改
          </button>
          <button
            className="btn sm primary"
            disabled={!dirty || saving || !syntax.ok}
            onClick={() => void handleSave()}
          >
            <Save className="ic xs" />
            {saving ? "保存中…" : "原子保存 (⌘S)"}
          </button>
        </div>
      </div>
    </div>
  );
}
