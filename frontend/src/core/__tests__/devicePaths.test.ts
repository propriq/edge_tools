import { describe, expect, it } from "vitest";
import {
  adaptPathForUsername,
  defaultLogRootForUser,
  defaultWorkDirForUser,
  homeDirForUsername,
  isDefaultUserLogRoot,
  isHomeScopedPath,
} from "../devicePaths";

describe("devicePaths", () => {
  it("builds user-scoped home, logRoot, and defaultDir for SSH and local devices", () => {
    expect(homeDirForUsername("unitree", "edge")).toBe("/home/unitree");
    expect(homeDirForUsername("erc2500", "edge")).toBe("/home/erc2500");
    expect(homeDirForUsername("root", "edge")).toBe("/root");
    expect(homeDirForUsername("", "edge")).toBe("~");
    expect(homeDirForUsername("unitree", "local")).toBe("~");

    expect(defaultLogRootForUser("unitree", "edge")).toBe("/home/unitree/workspace/logs");
    expect(defaultWorkDirForUser("unitree", "edge")).toBe("/home/unitree/workspace");
    expect(defaultLogRootForUser("erc2500", "edge")).toBe("/home/erc2500/workspace/logs");
    expect(defaultWorkDirForUser("erc2500", "edge")).toBe("/home/erc2500/workspace");
    expect(defaultLogRootForUser("root", "edge")).toBe("/root/workspace/logs");
    expect(defaultLogRootForUser("erc2500", "local")).toBe("~/workspace/logs");
  });

  it("adapts host/template paths to target username while preserving subpaths and non-home paths", () => {
    expect(adaptPathForUsername("/home/erc2500/workspace/logs", "unitree", "edge", "logs")).toBe(
      "/home/unitree/workspace/logs",
    );
    expect(adaptPathForUsername("/home/erc2500/robot_ws/logs", "unitree", "edge", "logs")).toBe(
      "/home/unitree/robot_ws/logs",
    );
    expect(adaptPathForUsername("~/workspace/logs", "unitree", "edge", "logs")).toBe(
      "/home/unitree/workspace/logs",
    );
    expect(adaptPathForUsername("~/custom/logs", "erc2500", "edge", "logs")).toBe(
      "/home/erc2500/custom/logs",
    );
    expect(adaptPathForUsername("/home/erc2500/workspace", "root", "edge", "workspace")).toBe(
      "/root/workspace",
    );
    expect(adaptPathForUsername("/root/workspace/logs", "unitree", "edge", "logs")).toBe(
      "/home/unitree/workspace/logs",
    );
    expect(adaptPathForUsername("/home/erc2500", "unitree", "edge", "workspace")).toBe(
      "/home/unitree",
    );
    // Clearing username mid-edit degrades smoothly to `~`, then expands again when typing next username
    const midEdit = adaptPathForUsername("/home/erc2500/robot_ws/logs", "", "edge", "logs");
    expect(midEdit).toBe("~/robot_ws/logs");
    expect(adaptPathForUsername(midEdit, "unitree", "edge", "logs")).toBe(
      "/home/unitree/robot_ws/logs",
    );
    // Global non-home paths stay untouched
    expect(adaptPathForUsername("/var/log/robot", "unitree", "edge", "logs")).toBe(
      "/var/log/robot",
    );
    // Empty falls back to default for target user
    expect(adaptPathForUsername("", "unitree", "edge", "logs")).toBe(
      "/home/unitree/workspace/logs",
    );
    expect(adaptPathForUsername(undefined, "erc2500", "edge", "workspace")).toBe(
      "/home/erc2500/workspace",
    );
    // Local mode normalizes back to ~
    expect(adaptPathForUsername("/home/erc2500/workspace/logs", "erc2500", "local", "logs")).toBe(
      "~/workspace/logs",
    );
  });

  it("detects home-scoped and default log root paths accurately", () => {
    expect(isHomeScopedPath("~/workspace/logs")).toBe(true);
    expect(isHomeScopedPath("/home/unitree/logs")).toBe(true);
    expect(isHomeScopedPath("/root/workspace")).toBe(true);
    expect(isHomeScopedPath("/var/log/robot")).toBe(false);

    expect(isDefaultUserLogRoot("/home/unitree/workspace/logs", "unitree", "edge")).toBe(true);
    expect(isDefaultUserLogRoot("~/workspace/logs", "unitree", "edge")).toBe(true);
    expect(isDefaultUserLogRoot("/home/unitree/custom/logs", "unitree", "edge")).toBe(false);
  });
});
