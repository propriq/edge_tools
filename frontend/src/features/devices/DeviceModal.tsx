import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  Copy,
  Cpu,
  KeyRound,
  Lock,
  Server,
  Settings2,
  SlidersHorizontal,
  Trash2,
  Unlink,
  Undo2,
  X,
} from "lucide-react";
import { ModalDialog } from "../../core/ModalDialog";
import {
  adaptPathForUsername,
  defaultLogRootForUser,
  defaultWorkDirForUser,
  isDefaultUserLogRoot,
  isHomeScopedPath,
} from "../../core/devicePaths";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import {
  buildUniqueBoardName,
  findMatchingBoardPreset,
  formatPresetEndpoint,
  getBoardShortLabel,
  rankBoardPresetsForHost,
  type QuickBoardPreset,
} from "../chrome/boardTopology";
import { DeviceRoutesSection } from "./DeviceRoutesSection";
import { HopChainPreview } from "./HopChainPreview";
import { JumpHostPicker } from "./JumpHostPicker";

function buildUniqueCloneName(baseName: string, existingNames: Set<string>): string {
  const clean = baseName.trim().replace(/\s*副本(?:\s*\d+)?$/, "");
  const first = `${clean} 副本`;
  if (!existingNames.has(first)) return first;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${clean} 副本 ${i}`;
    if (!existingNames.has(candidate)) return candidate;
  }
  return `${clean} 副本 ${Date.now().toString().slice(-3)}`;
}

export function DeviceModal() {
  const modal = useWorkbenchStore((s) => s.deviceModal);
  const setModal = useWorkbenchStore((s) => s.setDeviceModal);
  const setSettingsOpen = useWorkbenchStore((s) => s.setSettingsOpen);
  const devices = useWorkbenchStore((s) => s.devices);
  const groups = useWorkbenchStore((s) => s.groups);
  const boardPresets = useWorkbenchStore((s) => s.boardPresets);
  const createDevice = useWorkbenchStore((s) => s.createDevice);
  const updateDevice = useWorkbenchStore((s) => s.updateDevice);
  const deleteDevice = useWorkbenchStore((s) => s.deleteDevice);
  const upsertRoute = useWorkbenchStore((s) => s.upsertRoute);
  const activateRoute = useWorkbenchStore((s) => s.activateRoute);
  const deleteRoute = useWorkbenchStore((s) => s.deleteRoute);
  const toast = useWorkbenchStore((s) => s.toast);

  const editing = modal.editId ? devices.find((d) => d.id === modal.editId) : undefined;
  const cloning =
    !editing && modal.cloneFromId
      ? devices.find((d) => d.id === modal.cloneFromId)
      : undefined;

  const [name, setName] = useState("");
  const [boardRole, setBoardRole] = useState("");
  const [hostDeviceId, setHostDeviceId] = useState<string | null>(null);
  const [confirmDetach, setConfirmDetach] = useState(false);
  const [kind, setKind] = useState("edge");
  const [groupId, setGroupId] = useState("ungrouped");
  const [host, setHost] = useState("192.168.");
  const [port, setPort] = useState("22");
  const [username, setUsername] = useState("erc2500");
  const [authType, setAuthType] = useState("password");
  const [password, setPassword] = useState("1");
  const [keyPath, setKeyPath] = useState("~/.ssh/id_ed25519");
  const [passphrase, setPassphrase] = useState("");
  const [jumpDeviceId, setJumpDeviceId] = useState("");
  const [logRoot, setLogRoot] = useState("/home/erc2500/workspace/logs");
  const [defaultDir, setDefaultDir] = useState("/home/erc2500/workspace");
  const [logRootEdited, setLogRootEdited] = useState(false);
  const [defaultDirEdited, setDefaultDirEdited] = useState(false);
  const [termInitCmd, setTermInitCmd] = useState("");
  const [termAutoCdDefault, setTermAutoCdDefault] = useState(false);
  const [termReinitOnReconnect, setTermReinitOnReconnect] = useState(true);
  const [webPort, setWebPort] = useState("");
  const [advOpen, setAdvOpen] = useState(false);
  const [routesOpen, setRoutesOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const termInitRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!modal.open || !modal.openTerminalInit) return;
    const timer = window.setTimeout(() => {
      const el = termInitRef.current;
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.focus();
    }, 160);
    return () => window.clearTimeout(timer);
  }, [modal.open, modal.openTerminalInit, modal.editId]);

  useEffect(() => {
    if (!modal.open) return;
    setAdvOpen(Boolean(modal.openAdvanced || modal.openTerminalInit));
    setRoutesOpen(Boolean(modal.openRoutes));
    setConfirmDelete(false);
    setConfirmDetach(false);
    setLogRootEdited(false);
    setDefaultDirEdited(false);
    if (editing) {
      const parent = editing.hostDeviceId
        ? devices.find((d) => d.id === editing.hostDeviceId)
        : undefined;
      setName(editing.name);
      setHostDeviceId(parent ? parent.id : null);
      setBoardRole(
        parent ? getBoardShortLabel(editing, parent) : editing.boardRole || "",
      );
      // Normalize legacy "server" into "edge" so only meaningful roles remain ("edge" | "jump" | "local")
      setKind(
        editing.kind === "local"
          ? "local"
          : editing.kind === "jump"
            ? "jump"
            : "edge",
      );
      setGroupId(editing.groupId);
      setHost(editing.host);
      setPort(String(editing.port || 22));
      setUsername(editing.username);
      setAuthType(editing.authType);
      setPassword("");
      setPassphrase("");
      setKeyPath(editing.keyPath || "~/.ssh/id_ed25519");
      setJumpDeviceId(editing.jumpDeviceId || "");
      setLogRoot(editing.logRoot || defaultLogRootForUser(editing.username, editing.kind));
      setDefaultDir(editing.defaultDir || defaultWorkDirForUser(editing.username, editing.kind));
      setTermInitCmd(editing.termInitCmd || "");
      setTermAutoCdDefault(Boolean(editing.termAutoCdDefault));
      setTermReinitOnReconnect(editing.termReinitOnReconnect !== false);
      setWebPort(editing.webPort ? String(editing.webPort) : "");
    } else if (cloning) {
      const parent = cloning.hostDeviceId
        ? devices.find((d) => d.id === cloning.hostDeviceId)
        : undefined;
      const existingNames = new Set(devices.map((d) => d.name));
      setName(buildUniqueCloneName(cloning.name, existingNames));
      setHostDeviceId(parent ? parent.id : null);
      setBoardRole(
        parent ? `${getBoardShortLabel(cloning, parent)} 2` : cloning.boardRole || "",
      );
      setKind(
        cloning.kind === "local"
          ? "local"
          : cloning.kind === "jump"
            ? "jump"
            : "edge",
      );
      setGroupId(cloning.groupId);
      setHost(cloning.host);
      setPort(String(cloning.port || 22));
      setUsername(cloning.username);
      setAuthType(cloning.authType);
      setPassword("");
      setPassphrase("");
      setKeyPath(cloning.keyPath || "~/.ssh/id_ed25519");
      setJumpDeviceId(cloning.jumpDeviceId || "");
      setLogRoot(cloning.logRoot || defaultLogRootForUser(cloning.username, cloning.kind));
      setDefaultDir(cloning.defaultDir || defaultWorkDirForUser(cloning.username, cloning.kind));
      setTermInitCmd(cloning.termInitCmd || "");
      setTermAutoCdDefault(Boolean(cloning.termAutoCdDefault));
      setTermReinitOnReconnect(cloning.termReinitOnReconnect !== false);
      setWebPort(cloning.webPort ? String(cloning.webPort) : "");
    } else {
      const defaultHostDev = modal.defaultHostDeviceId
        ? devices.find((d) => d.id === modal.defaultHostDeviceId)
        : undefined;
      const hasQuickDraft =
        modal.defaultHost !== undefined || modal.defaultBoardRole !== undefined;
      const hostCompanions = defaultHostDev
        ? devices.filter((d) => d.hostDeviceId === defaultHostDev.id)
        : [];
      const currentPresets = useWorkbenchStore.getState().boardPresets;
      const firstPreset =
        defaultHostDev && !hasQuickDraft
          ? rankBoardPresetsForHost(defaultHostDev, hostCompanions, currentPresets).find(
              (p) => !p.alreadyUsed,
            )
          : undefined;
      setHostDeviceId(defaultHostDev ? defaultHostDev.id : null);
      setBoardRole(
        modal.defaultBoardRole !== undefined
          ? modal.defaultBoardRole
          : defaultHostDev
            ? firstPreset?.role || ""
            : "",
      );
      setName(modal.defaultName || "");
      setKind("edge");
      setGroupId(
        defaultHostDev?.groupId ||
          modal.defaultGroupId ||
          groups[0]?.id ||
          "ungrouped",
      );
      setHost(
        modal.defaultHost !== undefined
          ? modal.defaultHost
          : defaultHostDev
            ? firstPreset?.host || "192.168."
            : "192.168.",
      );
      setPort(
        String(modal.defaultPort ?? (defaultHostDev ? firstPreset?.port || 22 : 22)),
      );
      const initUser =
        modal.defaultUsername !== undefined
          ? modal.defaultUsername || (defaultHostDev?.username || "root")
          : defaultHostDev
            ? firstPreset?.username || defaultHostDev.username || "root"
            : "erc2500";
      setUsername(initUser);
      setAuthType("password");
      setPassword(
        modal.defaultPassword !== undefined
          ? modal.defaultPassword
          : defaultHostDev
            ? firstPreset?.password || ""
            : "1",
      );
      setPassphrase("");
      setKeyPath("~/.ssh/id_ed25519");
      setJumpDeviceId(
        defaultHostDev ? defaultHostDev.id : modal.defaultJumpDeviceId || "",
      );
      const explicitLogRoot =
        modal.defaultLogRoot !== undefined
          ? modal.defaultLogRoot.trim()
          : defaultHostDev
            ? firstPreset?.logRoot?.trim() || ""
            : "";
      const explicitDefaultDir =
        modal.defaultDefaultDir !== undefined
          ? modal.defaultDefaultDir.trim()
          : defaultHostDev
            ? firstPreset?.defaultDir?.trim() || ""
            : "";
      setLogRoot(
        explicitLogRoot ||
          adaptPathForUsername(defaultHostDev?.logRoot, initUser, "edge", "logs"),
      );
      setDefaultDir(
        explicitDefaultDir ||
          adaptPathForUsername(defaultHostDev?.defaultDir, initUser, "edge", "workspace"),
      );
      setLogRootEdited(Boolean(explicitLogRoot));
      setDefaultDirEdited(Boolean(explicitDefaultDir));
      setTermInitCmd("");
      setTermAutoCdDefault(false);
      setTermReinitOnReconnect(true);
      setWebPort("");
    }
  }, [
    modal.open,
    modal.defaultGroupId,
    modal.defaultJumpDeviceId,
    modal.defaultHostDeviceId,
    modal.defaultBoardRole,
    modal.defaultName,
    modal.defaultHost,
    modal.defaultPort,
    modal.defaultUsername,
    modal.defaultPassword,
    modal.defaultLogRoot,
    modal.defaultDefaultDir,
    modal.openRoutes,
    modal.openAdvanced,
    modal.openTerminalInit,
    editing?.id,
    cloning?.id,
  ]);

  // Keep primary connection fields synced when user activates/edits a route inside the open modal
  useEffect(() => {
    if (!modal.open || !editing) return;
    setHost(editing.host);
    setPort(String(editing.port || 22));
    setUsername(editing.username);
    setAuthType(editing.authType);
    setKeyPath(editing.keyPath || "~/.ssh/id_ed25519");
    setJumpDeviceId(editing.jumpDeviceId || "");
  }, [
    modal.open,
    editing?.host,
    editing?.port,
    editing?.username,
    editing?.authType,
    editing?.keyPath,
    editing?.jumpDeviceId,
  ]);

  const hostDevice = useMemo(
    () => (hostDeviceId ? devices.find((d) => d.id === hostDeviceId) : undefined),
    [devices, hostDeviceId],
  );
  const isCompanionMode = Boolean(hostDevice);
  const wasOriginallyCompanion = Boolean(editing?.hostDeviceId);
  const isPendingDetach = wasOriginallyCompanion && !isCompanionMode;

  const ownedCompanions = useMemo(
    () => (editing ? devices.filter((d) => d.hostDeviceId === editing.id) : []),
    [devices, editing],
  );

  const companionPresets = useMemo(() => {
    if (!hostDevice || editing || cloning) return [];
    const existingCompanions = devices.filter((d) => d.hostDeviceId === hostDevice.id);
    return rankBoardPresetsForHost(hostDevice, existingCompanions, boardPresets);
  }, [boardPresets, cloning, devices, editing, hostDevice]);

  const activeCompanionPreset = useMemo(() => {
    if (!companionPresets.length) return null;
    return findMatchingBoardPreset(companionPresets, {
      role: boardRole,
      host,
      port: Number(port) || 22,
      username,
    });
  }, [boardRole, companionPresets, host, port, username]);

  const applyCompanionPreset = (preset: QuickBoardPreset) => {
    setBoardRole(preset.role);
    setHost(preset.host);
    setPort(String(preset.port || 22));
    setUsername(preset.username);
    setPassword(preset.password || "");
    if (preset.password) {
      setAuthType("password");
    }
    const presetLogRoot = preset.logRoot?.trim();
    if (presetLogRoot) {
      setLogRoot(presetLogRoot);
      setLogRootEdited(true);
    } else if (!logRootEdited) {
      setLogRoot(
        adaptPathForUsername(hostDevice?.logRoot, preset.username, "edge", "logs"),
      );
    }
    const presetDefaultDir = preset.defaultDir?.trim();
    if (presetDefaultDir) {
      setDefaultDir(presetDefaultDir);
      setDefaultDirEdited(true);
    } else if (!defaultDirEdited) {
      setDefaultDir(
        adaptPathForUsername(hostDevice?.defaultDir, preset.username, "edge", "workspace"),
      );
    }
  };

  const companionCanonicalPreview = useMemo(() => {
    if (!hostDevice) return name.trim();
    const role = boardRole.trim() || "子板";
    const others = editing
      ? devices.filter((d) => d.id !== editing.id)
      : devices;
    return buildUniqueBoardName(hostDevice.name, role, others).name;
  }, [boardRole, devices, editing, hostDevice, name]);

  const groupNameById = new Map(groups.map((g) => [g.id, g.name]));
  const deviceNameById = new Map(devices.map((d) => [d.id, d.name]));

  // Compact live summary shown on the collapsed "高级选项" trigger
  const summaryParts: string[] = [];
  if (kind === "local") {
    summaryParts.push("本机调试");
  } else {
    if (!isCompanionMode && kind === "jump") {
      summaryParts.push("跳板机");
    }
    summaryParts.push(
      authType === "key" ? "私钥认证" : authType === "none" ? "免密/默认密钥" : "密码认证",
    );
    if (webPort.trim()) summaryParts.push(`Web :${webPort.trim()}`);
  }
  if (logRoot && !isDefaultUserLogRoot(logRoot, username, kind)) {
    summaryParts.push(`日志 ${logRoot}`);
  }
  if (termInitCmd.trim() || termAutoCdDefault) {
    summaryParts.push("终端自动注入");
  }

  const handleUsernameChange = (nextUser: string) => {
    setUsername(nextUser);
    if (kind !== "local") {
      if (!logRootEdited && isHomeScopedPath(logRoot)) {
        setLogRoot(adaptPathForUsername(logRoot, nextUser, kind, "logs"));
      }
      if (!defaultDirEdited && isHomeScopedPath(defaultDir)) {
        setDefaultDir(adaptPathForUsername(defaultDir, nextUser, kind, "workspace"));
      }
    }
  };

  const handleKindChange = (nextKind: string) => {
    setKind(nextKind);
    if (!logRootEdited && isHomeScopedPath(logRoot)) {
      setLogRoot(adaptPathForUsername(logRoot, username, nextKind, "logs"));
    }
    if (!defaultDirEdited && isHomeScopedPath(defaultDir)) {
      setDefaultDir(adaptPathForUsername(defaultDir, username, nextKind, "workspace"));
    }
  };

  const handleDetachToStandalone = () => {
    if (!confirmDetach) {
      setConfirmDetach(true);
      return;
    }
    setConfirmDetach(false);
    setHostDeviceId(null);
    // Default detached companion to direct connect so user can plug Ethernet or pick any jump host
    setJumpDeviceId("");
    if (editing && !name.trim()) {
      setName(editing.name);
    }
  };

  const handleUndoDetach = () => {
    if (!editing?.hostDeviceId) return;
    setHostDeviceId(editing.hostDeviceId);
    setJumpDeviceId(editing.hostDeviceId);
    setConfirmDetach(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const effectiveRole = boardRole.trim();
    const effectiveName = isCompanionMode ? companionCanonicalPreview : name.trim();
    if (!effectiveName) {
      toast(
        isCompanionMode ? "请填写板卡简称" : "请填写设备名称",
        isCompanionMode ? "例如：Unitree / Orin / ERC" : undefined,
        "warn",
      );
      return;
    }
    if (kind !== "local") {
      const cleanHost = host.trim();
      if (!cleanHost || cleanHost === "192.168." || cleanHost.endsWith(".")) {
        toast("请填写完整的主机地址", "请补全主机 IP 或域名后再保存", "warn");
        return;
      }
    }

    setSaving(true);
    try {
      const parsedPort = Number(port) || 22;
      const parsedWebPort = webPort.trim() ? Number(webPort) || null : null;
      const effectiveGroupId =
        isCompanionMode && hostDevice ? hostDevice.groupId : groupId;
      const effectiveJumpId =
        isCompanionMode && hostDevice ? hostDevice.id : jumpDeviceId || null;

      const effectiveKind = isCompanionMode ? "edge" : kind;
      const trimmedUser = username.trim();
      const resolvedLogRoot =
        logRoot.trim() || defaultLogRootForUser(trimmedUser, effectiveKind);
      const resolvedDefaultDir =
        defaultDir.trim() || defaultWorkDirForUser(trimmedUser, effectiveKind);

      if (editing) {
        await updateDevice(editing.id, {
          name: effectiveName,
          kind: effectiveKind,
          groupId: effectiveGroupId,
          host: kind === "local" ? "" : host.trim(),
          port: parsedPort,
          username: trimmedUser,
          authType: kind === "local" ? "none" : authType,
          password: password || undefined,
          passphrase: passphrase || undefined,
          keyPath: authType === "key" ? keyPath.trim() : "",
          jumpDeviceId: effectiveJumpId,
          isJumpHost: !isCompanionMode && kind === "jump",
          hostDeviceId: isCompanionMode && hostDevice ? hostDevice.id : null,
          boardRole: isCompanionMode ? effectiveRole : "",
          logRoot: resolvedLogRoot,
          defaultDir: resolvedDefaultDir,
          termInitCmd: termInitCmd.replace(/\r\n/g, "\n").trim(),
          termAutoCdDefault,
          termReinitOnReconnect,
          webPort: parsedWebPort,
        });
      } else {
        await createDevice({
          name: effectiveName,
          kind: effectiveKind,
          groupId: effectiveGroupId,
          host: kind === "local" ? "" : host.trim(),
          port: parsedPort,
          username: trimmedUser,
          authType: kind === "local" ? "none" : authType,
          password: password || undefined,
          passphrase: passphrase || undefined,
          copySecretFromDeviceId:
            cloning?.hasSecret && !password && !passphrase ? cloning.id : undefined,
          keyPath: authType === "key" ? keyPath.trim() : "",
          jumpDeviceId: effectiveJumpId,
          isJumpHost: !isCompanionMode && kind === "jump",
          hostDeviceId: isCompanionMode && hostDevice ? hostDevice.id : null,
          boardRole: isCompanionMode ? effectiveRole : "",
          logRoot: resolvedLogRoot,
          defaultDir: resolvedDefaultDir,
          termInitCmd: termInitCmd.replace(/\r\n/g, "\n").trim(),
          termAutoCdDefault,
          termReinitOnReconnect,
          webPort: parsedWebPort,
        });
      }
      setModal({ open: false });
    } finally {
      setSaving(false);
    }
  };

  const modalTitle = editing
    ? isCompanionMode && hostDevice
      ? `编辑机内子板 · ${hostDevice.name} · ${boardRole.trim() || getBoardShortLabel(editing, hostDevice)}`
      : `编辑设备 · ${editing.name}`
    : cloning
      ? `复制设备 · 基于「${cloning.name}」`
      : isCompanionMode && hostDevice
        ? `为「${hostDevice.name}」挂接机内子板`
        : modal.defaultJumpDeviceId && deviceNameById.get(modal.defaultJumpDeviceId)
          ? `经由 ${deviceNameById.get(modal.defaultJumpDeviceId)} 添加设备`
          : "添加设备";

  return (
    <ModalDialog
      open={modal.open}
      onClose={() => setModal({ open: false })}
      canDismiss={!saving}
      asForm
      style={{ width: 530 }}
      ariaLabel={modalTitle}
      onSubmit={(e) => void handleSubmit(e)}
    >
        <div className="modal-h">
          <h3>
            {isCompanionMode ? <Cpu className="ic sm" /> : <Server className="ic sm" />}
            {modalTitle}
          </h3>
          <button
            type="button"
            className="icon-btn sm"
            onClick={() => setModal({ open: false })}
          >
            <X className="ic sm" />
          </button>
        </div>

        <div className="modal-b">
          {/* Companion-Board Ownership Guardrail Banner */}
          {isCompanionMode && hostDevice && (
            <div className="dm-comp-banner">
              <div className="dm-comp-info">
                <div className="dm-comp-title">
                  <Lock className="ic xs" />
                  <span>机内子板 · 归属于「{hostDevice.name}」</span>
                </div>
                <div className="dm-comp-sub">
                  经宿主内网直通，分组与外部连接方案自动跟随宿主，防止误改破坏拓扑。
                </div>
              </div>
              {editing && (
                <button
                  type="button"
                  className={`btn xs ${confirmDetach ? "primary" : ""}`}
                  onClick={handleDetachToStandalone}
                  title="解除与宿主的机身归属，转为独立设备（可自由改分组、跳板或网线直连）"
                >
                  <Unlink className="ic xs" />
                  <span>{confirmDetach ? "确认转为独立？" : "转为独立设备"}</span>
                </button>
              )}
            </div>
          )}

          {/* Undo notice when user just detached a companion board before saving */}
          {isPendingDetach && (
            <div className="dm-detach-notice">
              <span>已解除机内归属，保存后将成为独立设备（现可自由修改跳板与分组）。</span>
              <button type="button" className="btn xs ghost" onClick={handleUndoDetach}>
                <Undo2 className="ic xs" /> 撤销
              </button>
            </div>
          )}

          {/* Quick board preset strip when attaching a new companion board */}
          {isCompanionMode && hostDevice && !editing && !cloning && (
            <div className="dm-preset-bar">
              <span className="dm-preset-lbl">预置板卡</span>
              <div className="dm-preset-chips">
                {companionPresets.length > 0 ? (
                  companionPresets.map((p) => {
                    const isOn = activeCompanionPreset?.id === p.id;
                    const ep = formatPresetEndpoint(p.host, p.port);
                    return (
                      <button
                        key={p.id}
                        type="button"
                        className={`tp-preset-chip ${isOn ? "is-on" : ""} ${
                          p.alreadyUsed ? "is-used" : ""
                        }`}
                        title={`${p.username}@${ep}${p.password ? " · 含默认密码" : ""}${p.note ? ` · ${p.note}` : ""}`}
                        onClick={() => applyCompanionPreset(p)}
                      >
                        <span>{p.label}</span>
                        {p.password && <KeyRound className="tp-preset-key" aria-hidden="true" />}
                      </button>
                    );
                  })
                ) : (
                  <span className="muted small">暂无预置，可点击右侧管理添加</span>
                )}
              </div>
              <button
                type="button"
                className="tp-qadd-icon"
                title="管理板卡预置模板"
                onClick={() => {
                  setModal({ open: false });
                  setSettingsOpen(true, "boardPresets");
                }}
              >
                <Settings2 className="ic xs" />
              </button>
            </div>
          )}

          {/* Live topology chain preview */}
          {kind !== "local" && (
            <HopChainPreview
              devices={devices}
              jumpDeviceId={isCompanionMode && hostDevice ? hostDevice.id : jumpDeviceId}
              targetName={isCompanionMode ? boardRole || "子板" : name}
              targetHost={port && port !== "22" ? `${host}:${port}` : host}
              excludeDeviceId={editing?.id}
              companionHostName={isCompanionMode && hostDevice ? hostDevice.name : undefined}
              onClearJump={isCompanionMode ? undefined : () => setJumpDeviceId("")}
            />
          )}

          {/* Row 1: Name / Board Role + Host IP & SSH Port side-by-side */}
          <div className="form-grid">
            {isCompanionMode ? (
              <label className="field">
                <span>
                  板卡简称 <em>（自动防重名）</em>
                </span>
                <input
                  required
                  autoFocus={!modal.openTerminalInit}
                  value={boardRole}
                  onChange={(e) => setBoardRole(e.target.value)}
                  placeholder="如 Unitree / Orin / ERC"
                />
                <span className="field-hint">
                  完整标识：{companionCanonicalPreview}
                </span>
              </label>
            ) : (
              <label className="field">
                <span>设备名称</span>
                <input
                  required
                  autoFocus={!modal.openTerminalInit}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="如 Robot-01"
                />
              </label>
            )}

            {kind !== "local" ? (
              <div className="form-host-port">
                <label className="field">
                  <span>{isCompanionMode ? "内网 IP / 域名" : "主机 IP / 域名"}</span>
                  <input
                    required
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder={isCompanionMode ? "192.168.123.18" : "192.168.1.100"}
                  />
                </label>
                <label className="field">
                  <span>SSH 端口</span>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                  />
                </label>
              </div>
            ) : (
              <label className="field">
                <span>默认日志目录</span>
                <input
                  value={logRoot}
                  onChange={(e) => {
                    setLogRootEdited(true);
                    setLogRoot(e.target.value);
                  }}
                  placeholder={defaultLogRootForUser(username, kind)}
                />
              </label>
            )}
          </div>

          {/* Row 2: Credentials */}
          {kind !== "local" && (
            <div className="form-grid">
              <label className="field">
                <span>用户名</span>
                <input
                  value={username}
                  onChange={(e) => handleUsernameChange(e.target.value)}
                  placeholder={isCompanionMode ? "unitree / erc" : "erc2500 / root"}
                />
              </label>

              {authType === "key" ? (
                <label className="field">
                  <span>私钥路径</span>
                  <input
                    value={keyPath}
                    onChange={(e) => setKeyPath(e.target.value)}
                    placeholder="~/.ssh/id_ed25519"
                  />
                </label>
              ) : authType === "none" ? (
                <label className="field">
                  <span>登录凭据</span>
                  <input disabled value="免密 / 使用 ~/.ssh 默认密钥" />
                </label>
              ) : (
                <label className="field">
                  <span>
                    SSH 密码{" "}
                    {editing?.hasSecret ? (
                      <em>（留空保持不变）</em>
                    ) : cloning?.hasSecret ? (
                      <em>（留空继承原设备密码）</em>
                    ) : null}
                  </span>
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={
                      editing?.hasSecret
                        ? "已加密保存"
                        : cloning?.hasSecret
                          ? "已继承原设备密码，留空即可"
                          : "输入 SSH 密码"
                    }
                  />
                </label>
              )}
            </div>
          )}

          {/* Row 3: Group & Upstream Jump (locked in companion mode to guarantee topological integrity) */}
          {isCompanionMode && hostDevice ? (
            <div className="form-grid">
              <div className="field">
                <span>所属分组</span>
                <div className="dm-locked-field" title="分组自动跟随宿主设备，移动宿主时同步迁移">
                  <Lock className="ic xs" />
                  <span>
                    跟随宿主 · {groupNameById.get(hostDevice.groupId) || "未分组"}
                  </span>
                </div>
              </div>
              <div className="field">
                <span>经由跳板机</span>
                <div
                  className="dm-locked-field"
                  title="机内子板固定经由宿主内网直通；外部跳板请在宿主设备上配置"
                >
                  <Lock className="ic xs" />
                  <span>锁定经「{hostDevice.name}」直通</span>
                </div>
              </div>
            </div>
          ) : (
            <div className="form-grid">
              <label className="field">
                <span>所属分组</span>
                <select value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
                {ownedCompanions.length > 0 && (
                  <span className="field-hint">
                    移动分组将同步带动名下 {ownedCompanions.length} 块机内子板
                  </span>
                )}
              </label>
              {kind !== "local" ? (
                <div className="field">
                  <span>经由外部跳板机</span>
                  <JumpHostPicker
                    value={jumpDeviceId}
                    onChange={setJumpDeviceId}
                    devices={devices}
                    excludeDeviceId={editing?.id}
                  />
                </div>
              ) : (
                <label className="field">
                  <span>默认文件目录</span>
                  <input
                    value={defaultDir}
                    onChange={(e) => {
                      setDefaultDirEdited(true);
                      setDefaultDir(e.target.value);
                    }}
                    placeholder={defaultWorkDirForUser(username, kind)}
                  />
                </label>
              )}
            </div>
          )}

          {/* Multi-route profiles: ONLY on standalone / host devices */}
          {editing && kind !== "local" && !isCompanionMode && (
            <DeviceRoutesSection
              device={editing}
              devices={devices}
              open={routesOpen}
              onToggleOpen={() => setRoutesOpen((v) => !v)}
              defaultHost={host}
              defaultPort={port}
              defaultUsername={username}
              defaultAuthType={authType}
              defaultKeyPath={keyPath}
              onUpsertRoute={upsertRoute}
              onActivateRoute={activateRoute}
              onDeleteRoute={deleteRoute}
            />
          )}

          {/* Low-frequency Advanced Options */}
          <div className={`adv-box ${advOpen ? "is-open" : ""}`}>
            <button
              type="button"
              className="adv-toggle"
              onClick={() => setAdvOpen((v) => !v)}
            >
              <SlidersHorizontal className="ic xs" />
              <b>高级选项</b>
              <span className="adv-summary">{summaryParts.join(" · ")}</span>
              <ChevronDown className="ic xs adv-chev" />
            </button>

            <div className={`acc-body ${advOpen ? "is-open" : ""}`}>
              <div className="acc-inner">
                <div className="adv-content">
                  <div className="form-grid">
                    {!isCompanionMode && (
                      <label className="field">
                        <span>设备类型</span>
                        <select value={kind} onChange={(e) => handleKindChange(e.target.value)}>
                          <option value="edge">远端设备 (SSH)</option>
                          {(ownedCompanions.length === 0 || kind === "jump") && (
                            <option value="jump">跳板机 (常用跳板置顶)</option>
                          )}
                          {ownedCompanions.length === 0 && (
                            <option value="local">本机调试 (免 SSH)</option>
                          )}
                        </select>
                      </label>
                    )}

                    {kind !== "local" && (
                      <label className="field">
                        <span>认证方式</span>
                        <select
                          value={authType}
                          onChange={(e) => setAuthType(e.target.value)}
                        >
                          <option value="password">密码</option>
                          <option value="key">SSH 私钥文件</option>
                          <option value="none">无密码 / 默认密钥</option>
                        </select>
                      </label>
                    )}
                  </div>

                  {kind !== "local" && (
                    <>
                      {authType === "key" && (
                        <label className="field">
                          <span>私钥口令 <em>（如密钥已加密，留空表示无口令）</em></span>
                          <input
                            type="password"
                            value={passphrase}
                            onChange={(e) => setPassphrase(e.target.value)}
                            placeholder="可选"
                          />
                        </label>
                      )}

                      <div className="form-grid">
                        <label className="field">
                          <span>默认日志目录</span>
                          <input
                            value={logRoot}
                            onChange={(e) => {
                              setLogRootEdited(true);
                              setLogRoot(e.target.value);
                            }}
                            placeholder={defaultLogRootForUser(username, kind)}
                          />
                        </label>
                        <label className="field">
                          <span>
                            默认文件目录 <em>（目录浏览/传输起点）</em>
                          </span>
                          <input
                            value={defaultDir}
                            onChange={(e) => {
                              setDefaultDirEdited(true);
                              setDefaultDir(e.target.value);
                            }}
                            placeholder={defaultWorkDirForUser(username, kind)}
                          />
                        </label>
                      </div>

                      <div className="form-grid">
                        <label className="field">
                          <span>设备 Web 端口 <em>（可选，网页快捷入口）</em></span>
                          <input
                            type="number"
                            min={1}
                            max={65535}
                            value={webPort}
                            onChange={(e) => setWebPort(e.target.value)}
                            placeholder="如 8080"
                          />
                        </label>
                      </div>
                    </>
                  )}

                  <div className="dm-term-init-sec">
                    <label className="field">
                      <span>
                        终端启动自动注入命令 <em>（打开新终端时静默执行，支持多行与 #wait 500 延时）</em>
                      </span>
                      <textarea
                        ref={termInitRef}
                        className="dm-term-init-ta"
                        rows={3}
                        value={termInitCmd}
                        onChange={(e) => setTermInitCmd(e.target.value)}
                        placeholder={"如 source /opt/ros/humble/setup.bash\n或 docker exec -it robot_core bash"}
                      />
                    </label>
                    <div className="dm-term-init-opts">
                      <label className="dm-inline-chk">
                        <input
                          type="checkbox"
                          checked={termAutoCdDefault}
                          onChange={(e) => setTermAutoCdDefault(e.target.checked)}
                        />
                        <span>打开终端自动进入默认文件目录</span>
                      </label>
                      {kind !== "local" && (
                        <label className="dm-inline-chk">
                          <input
                            type="checkbox"
                            checked={termReinitOnReconnect}
                            onChange={(e) => setTermReinitOnReconnect(e.target.checked)}
                          />
                          <span>断线重连后重新注入</span>
                        </label>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="modal-f">
          {editing && (
            <>
              <button
                type="button"
                className={`btn ${confirmDelete ? "primary" : "ghost"}`}
                style={
                  confirmDelete
                    ? { background: "var(--err)", borderColor: "var(--err)" }
                    : { color: "var(--err)" }
                }
                onClick={() => {
                  if (!confirmDelete) {
                    setConfirmDelete(true);
                    return;
                  }
                  setModal({ open: false });
                  void deleteDevice(editing.id);
                }}
              >
                <Trash2 className="ic xs" />{" "}
                {confirmDelete
                  ? ownedCompanions.length > 0
                    ? `确认删除？（${ownedCompanions.length} 块子板将转为独立）`
                    : "确认删除设备？"
                  : isCompanionMode
                    ? "删除子板"
                    : "删除设备"}
              </button>
              {!confirmDelete && (
                <button
                  type="button"
                  className="btn ghost"
                  title="以当前设备全部参数为模板创建新设备"
                  onClick={() =>
                    setModal({ open: true, cloneFromId: editing.id })
                  }
                >
                  <Copy className="ic xs" /> 复制为新设备
                </button>
              )}
            </>
          )}
          <span className="grow" />
          <button
            type="button"
            className="btn"
            onClick={() => setModal({ open: false })}
          >
            取消
          </button>
          <button type="submit" className="btn primary" disabled={saving}>
            {saving ? "保存中…" : editing ? "保存更改" : "创建并连接"}
          </button>
        </div>
    </ModalDialog>
  );
}
