import { describe, expect, it } from "vitest";
import {
  extractTemplateVariables,
  formatSnippetCommandPreview,
  isLikelyDangerousCommand,
  parseTerminalCommandSteps,
  rankSnippetsForDevice,
  renderTerminalTemplate,
  resolveDeviceTerminalStartup,
  resolveTemplateVarValue,
} from "../terminalTemplates";
import type { DeviceRecord, TerminalSnippet } from "../types";

const mockDevice: DeviceRecord = {
  id: "dev-1",
  name: "Robot-01",
  shortCode: "R1",
  kind: "edge",
  groupId: "grp-robots",
  favorite: false,
  host: "192.168.10.21",
  port: 22,
  username: "erc",
  authType: "password",
  keyPath: "",
  jumpDeviceId: null,
  isJumpHost: false,
  hostDeviceId: null,
  boardRole: "",
  logRoot: "~/workspace/logs",
  defaultDir: "~/workspace",
  termInitCmd: "source /opt/ros/humble/setup.bash",
  termAutoCdDefault: true,
  termReinitOnReconnect: true,
  webPort: null,
  notes: "",
  sortOrder: 0,
  hasSecret: true,
  routes: [
    {
      id: "rt-1",
      deviceId: "dev-1",
      name: "直连",
      host: "10.0.0.88",
      port: 22,
      username: "unitree",
      authType: "password",
      keyPath: "",
      jumpDeviceId: null,
      isActive: true,
      sortOrder: 0,
      hasSecret: true,
    },
  ],
  createdAt: "",
  updatedAt: "",
};

const makeSnippet = (partial: Partial<TerminalSnippet>): TerminalSnippet => ({
  id: "sn-1",
  label: "测试",
  command: "echo ok",
  description: "",
  scopeType: "global",
  scopeId: null,
  category: "",
  execMode: "run",
  cwd: "",
  skipDeviceInit: false,
  confirmBeforeRun: false,
  sortOrder: 0,
  ...partial,
});

describe("terminalTemplates", () => {
  it("extracts user placeholders while skipping built-in device context vars", () => {
    const vars = extractTemplateVariables(
      "ssh {{user}}@{{host}} && journalctl -u {{service:robot-core}} -n {{lines:100}} --op {{action:status|restart|stop}} {{service}}",
    );
    expect(vars).toEqual([
      { name: "service", defaultValue: "robot-core", options: [] },
      { name: "lines", defaultValue: "100", options: [] },
      { name: "action", defaultValue: "status", options: ["status", "restart", "stop"] },
    ]);
  });

  it("renders built-in active route fields and user variables", () => {
    const out = renderTerminalTemplate(
      "cd {{default_dir}} && echo {{name}} {{user}}@{{host}} && systemctl {{action:status|restart}} {{service:nav}}",
      mockDevice,
      { action: "restart", service: "robot-core" },
    );
    expect(out).toBe(
      "cd ~/workspace && echo Robot-01 unitree@10.0.0.88 && systemctl restart robot-core",
    );
  });

  it("parses multi-line commands with #wait directives and flattens insert-only mode", () => {
    const script = "docker exec -it core bash\n#wait 500\nros2 topic list";
    expect(parseTerminalCommandSteps(script, true)).toEqual([
      { kind: "write", data: "docker exec -it core bash\n" },
      { kind: "wait", ms: 500 },
      { kind: "write", data: "ros2 topic list\n" },
    ]);
    expect(parseTerminalCommandSteps(script, false)).toEqual([
      { kind: "write", data: "docker exec -it core bash && ros2 topic list" },
    ]);
  });

  it("ranks device-scoped snippets ahead of group-scoped and global snippets", () => {
    const list = [
      makeSnippet({ id: "g", label: "全局磁盘", scopeType: "global", sortOrder: 0 }),
      makeSnippet({ id: "other", label: "他机专用", scopeType: "device", scopeId: "dev-2" }),
      makeSnippet({ id: "grp", label: "分组监控", scopeType: "group", scopeId: "grp-robots" }),
      makeSnippet({ id: "dev", label: "本机容器", scopeType: "device", scopeId: "dev-1" }),
    ];
    const ranked = rankSnippetsForDevice(list, mockDevice);
    expect(ranked.map((r) => r.snippet.id)).toEqual(["dev", "grp", "g"]);
  });

  it("resolves device auto-cd, initCmd, skipDeviceInit, and reconnect rules", () => {
    expect(resolveDeviceTerminalStartup({ device: mockDevice })).toEqual({
      cwd: "~/workspace",
      initCmd: "source /opt/ros/humble/setup.bash",
    });

    expect(
      resolveDeviceTerminalStartup({
        device: mockDevice,
        explicitInitCmd: "ros2 topic hz /odom",
      }),
    ).toEqual({
      cwd: "~/workspace",
      initCmd: "source /opt/ros/humble/setup.bash\n#wait 150\nros2 topic hz /odom",
    });

    expect(
      resolveDeviceTerminalStartup({
        device: mockDevice,
        skipDeviceInit: true,
        explicitInitCmd: "docker exec -it core bash",
      }),
    ).toEqual({
      cwd: undefined,
      initCmd: "docker exec -it core bash",
    });

    expect(
      resolveDeviceTerminalStartup({
        device: { ...mockDevice, termReinitOnReconnect: false },
        explicitInitCmd: "ros2 topic hz /odom",
        isReconnect: true,
      }),
    ).toEqual({
      cwd: "~/workspace",
      initCmd: undefined,
    });
  });

  it("detects dangerous commands and formats multi-line previews", () => {
    expect(isLikelyDangerousCommand("sudo reboot")).toBe(true);
    expect(isLikelyDangerousCommand("rm -rf /tmp/foo")).toBe(true);
    expect(isLikelyDangerousCommand("systemctl restart robot-core")).toBe(true);
    expect(isLikelyDangerousCommand("df -h")).toBe(false);
    expect(formatSnippetCommandPreview("docker exec -it app bash\n#wait 400\nls -la")).toBe(
      "docker exec -it app bash  (+2行)",
    );
  });

  it("validates cached enum template values and honors custom EOL for local Windows PTY", () => {
    const enumVar = {
      name: "action",
      defaultValue: "status",
      options: ["status", "restart", "stop"],
    };
    expect(resolveTemplateVarValue(enumVar, { action: "restart" })).toBe("restart");
    expect(resolveTemplateVarValue(enumVar, { action: "stale_removed_option" })).toBe("status");
    expect(resolveTemplateVarValue(enumVar, {})).toBe("status");

    const freeVar = { name: "service", defaultValue: "nav", options: [] };
    expect(resolveTemplateVarValue(freeVar, { service: "slam" })).toBe("slam");
    expect(resolveTemplateVarValue(freeVar, {})).toBe("nav");

    expect(parseTerminalCommandSteps("echo hi\n#wait 100\ndir", true, "\r")).toEqual([
      { kind: "write", data: "echo hi\r" },
      { kind: "wait", ms: 100 },
      { kind: "write", data: "dir\r" },
    ]);
  });
});
