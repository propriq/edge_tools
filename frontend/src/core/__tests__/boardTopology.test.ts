import { describe, expect, it } from "vitest";
import {
  buildSshCommand,
  buildUniqueBoardName,
  findMatchingBoardPreset,
  findSameEndpointDevices,
  formatPresetEndpoint,
  getBoardShortLabel,
  isCompanionBoard,
  partitionExternalJumpCandidates,
  rankBoardPresetsForHost,
  resolveDockHostId,
  resolveRobotBoardGroup,
  suggestQuickBoardPresets,
} from "../../features/chrome/boardTopology";
import type { BoardPresetRecord, DeviceRecord } from "../types";

function makeDevice(
  overrides: Partial<DeviceRecord> & { id: string; name: string },
): DeviceRecord {
  return {
    shortCode: "",
    kind: "edge",
    groupId: "g1",
    favorite: false,
    host: "192.168.10.45",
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
    termInitCmd: "",
    termAutoCdDefault: false,
    termReinitOnReconnect: true,
    webPort: null,
    notes: "",
    sortOrder: 0,
    hasSecret: true,
    routes: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("boardTopology (MIGRATION_005 explicit hostDeviceId decoupling)", () => {
  it("folds only explicitly attached companion boards (hostDeviceId) symmetrically for ERC -> Unitree and Unitree -> ERC", () => {
    const erc = makeDevice({
      id: "erc1",
      name: "Robot-01",
      shortCode: "114",
      host: "192.168.1.100",
    });
    const unitree = makeDevice({
      id: "u1",
      name: "Robot-01 · Unitree",
      host: "192.168.123.18",
      username: "unitree",
      jumpDeviceId: "erc1",
      hostDeviceId: "erc1",
      boardRole: "Unitree",
    });

    // Reverse direction: algorithm engineer directly connected to Unitree 123-subnet, hopping into ERC
    const directUnitree = makeDevice({
      id: "du1",
      name: "Unitree-123直连",
      host: "192.168.123.18",
      username: "unitree",
    });
    const innerErc = makeDevice({
      id: "ierc1",
      name: "Unitree-123直连 · ERC",
      host: "192.168.123.162",
      username: "erc",
      jumpDeviceId: "du1",
      hostDeviceId: "du1",
      boardRole: "ERC",
    });

    const all = [erc, unitree, directUnitree, innerErc];

    expect(isCompanionBoard(erc, all)).toBe(false);
    expect(isCompanionBoard(unitree, all)).toBe(true);
    expect(resolveDockHostId(unitree.id, all)).toBe("erc1");

    expect(isCompanionBoard(directUnitree, all)).toBe(false);
    expect(isCompanionBoard(innerErc, all)).toBe(true);
    expect(resolveDockHostId(innerErc.id, all)).toBe("du1");

    const grpFromUnitree = resolveRobotBoardGroup(unitree, all);
    expect(grpFromUnitree.host.id).toBe("erc1");
    expect(grpFromUnitree.boards.map((b) => b.id)).toEqual(["erc1", "u1"]);

    const grpFromReverse = resolveRobotBoardGroup(innerErc, all);
    expect(grpFromReverse.host.id).toBe("du1");
    expect(grpFromReverse.boards.map((b) => b.id)).toEqual(["du1", "ierc1"]);
  });

  it("never confuses external jump hops with internal companion boards, even if the jump host has kind='edge'", () => {
    const bastion = makeDevice({
      id: "jump-gw",
      name: "jump-gw",
      kind: "edge", // ordinary jump server without kind='jump'
      host: "192.168.10.45",
    });
    const dogA = makeDevice({
      id: "dogA",
      name: "Robot-01",
      kind: "edge",
      host: "192.168.1.100",
      jumpDeviceId: "jump-gw",
      hostDeviceId: null, // external hop only, NOT an internal board of jump-gw!
    });
    const dogUnitree = makeDevice({
      id: "dogU",
      name: "Robot-01 · Unitree",
      kind: "edge",
      host: "192.168.123.18",
      jumpDeviceId: "dogA",
      hostDeviceId: "dogA",
      boardRole: "Unitree",
    });

    const all = [bastion, dogA, dogUnitree];

    // Switching dogA's external jump host never teleports dogA into jump-gw's capsule
    expect(isCompanionBoard(dogA, all)).toBe(false);
    expect(resolveDockHostId(dogA.id, all)).toBe("dogA");
    expect(isCompanionBoard(dogUnitree, all)).toBe(true);
    expect(resolveDockHostId(dogUnitree.id, all)).toBe("dogA");

    // Bastion sees dogA as an independent downstream device, not a folded companion
    const bastionGroup = resolveRobotBoardGroup(bastion, all);
    expect(bastionGroup.companions).toHaveLength(0);
    expect(bastionGroup.independentDownstream.map((d) => d.id)).toEqual(["dogA"]);

    // External jump candidates exclude companion boards and never auto-promote dogA just for owning dogUnitree
    const candidatesForOther = partitionExternalJumpCandidates(all, "some-new-dog");
    expect(candidatesForOther.jumpHosts.map((d) => d.id)).toEqual(["jump-gw"]);
    expect(candidatesForOther.otherDevices.map((d) => d.id)).toEqual(["dogA"]);
  });

  it("never leaks legacy numeric shortCode into board labels and generates collision-free names for factory fleets", () => {
    const ercA = makeDevice({
      id: "a",
      name: "Robot-01",
      shortCode: "114",
      host: "192.168.1.100",
    });
    const uA = makeDevice({
      id: "ua",
      name: "Robot-01 · Unitree",
      shortCode: "18",
      host: "192.168.123.18",
      jumpDeviceId: "a",
      hostDeviceId: "a",
      boardRole: "Unitree",
    });
    const ercB = makeDevice({ id: "b", name: "Go2-巡检02", host: "192.168.10.12" });
    const directU = makeDevice({
      id: "du",
      name: "Unitree-网线直连",
      host: "192.168.123.18",
    });

    // Legacy shortCode "114" must NEVER appear as board label
    expect(getBoardShortLabel(ercA, ercA)).toBe("主控");
    expect(getBoardShortLabel(uA, ercA)).toBe("Unitree");

    // Different dog creating "Unitree" -> unique canonical name + clean boardRole
    expect(buildUniqueBoardName("Go2-巡检02", "Unitree", [ercA, uA, ercB])).toEqual({
      name: "Go2-巡检02 · Unitree",
      boardRole: "Unitree",
    });

    // Duplicate role on the same dog -> auto-suffixed #2
    expect(buildUniqueBoardName("Robot-01", "Unitree", [ercA, uA])).toEqual({
      name: "Robot-01 · Unitree #2",
      boardRole: "Unitree",
    });

    // Fallback stripping when boardRole is empty
    const legacyChild = makeDevice({
      id: "leg",
      name: "Robot-01 · Orin感知",
      shortCode: "161",
      jumpDeviceId: "a",
      hostDeviceId: "a",
      boardRole: "",
    });
    expect(getBoardShortLabel(legacyChild, ercA)).toBe("Orin感知");

    // Detects sibling devices sharing factory 192.168.123.18:22
    expect(findSameEndpointDevices(uA, [ercA, uA, ercB, directU]).map((d) => d.id)).toEqual([
      "du",
    ]);
  });

  it("builds chained 3-hop ssh -J commands (bastion -> host -> companion) and symmetric quick presets", () => {
    const jumpGw = makeDevice({
      id: "jump-gw",
      name: "jump-gw",
      kind: "jump",
      host: "192.168.10.45",
      username: "ops",
    });
    const erc = makeDevice({
      id: "erc",
      name: "Robot-01",
      host: "192.168.1.100",
      username: "erc",
      jumpDeviceId: "jump-gw",
    });
    const unitree = makeDevice({
      id: "u",
      name: "Robot-01 · Unitree",
      host: "192.168.123.18",
      username: "unitree",
      jumpDeviceId: "erc",
      hostDeviceId: "erc",
      boardRole: "Unitree",
    });

    expect(buildSshCommand(erc, [jumpGw, erc, unitree])).toBe(
      "ssh -J ops@192.168.10.45 erc@192.168.1.100",
    );
    expect(buildSshCommand(unitree, [jumpGw, erc, unitree])).toBe(
      "ssh -J ops@192.168.10.45,erc@192.168.1.100 unitree@192.168.123.18",
    );

    expect(suggestQuickBoardPresets(erc)[0].role).toBe("Unitree");
    expect(suggestQuickBoardPresets(unitree)[0].role).toBe("ERC");
  });

  it("ranks user-configured presets by demoting host/already-attached endpoints while keeping order", () => {
    const host = makeDevice({
      id: "erc",
      name: "Robot-01",
      host: "192.168.123.162",
      username: "erc",
    });
    const attachedUnitree = makeDevice({
      id: "u",
      name: "Robot-01 · Unitree",
      host: "192.168.123.18",
      username: "unitree",
      hostDeviceId: "erc",
      boardRole: "Unitree",
    });
    const presets: BoardPresetRecord[] = [
      {
        id: "bp-1",
        role: "Unitree",
        host: "192.168.123.18",
        port: 22,
        username: "unitree",
        password: "123",
        logRoot: "",
        defaultDir: "",
        note: "",
        sortOrder: 0,
        createdAt: "",
        updatedAt: "",
      },
      {
        id: "bp-2",
        role: "Orin",
        host: "192.168.123.161",
        port: 22,
        username: "unitree",
        password: "",
        logRoot: "",
        defaultDir: "",
        note: "",
        sortOrder: 1,
        createdAt: "",
        updatedAt: "",
      },
      {
        id: "bp-3",
        role: "ERC",
        host: "192.168.123.162",
        port: 22,
        username: "erc",
        password: "",
        logRoot: "",
        defaultDir: "",
        note: "",
        sortOrder: 2,
        createdAt: "",
        updatedAt: "",
      },
    ];

    const ranked = rankBoardPresetsForHost(host, [attachedUnitree], presets);
    expect(ranked.map((r) => r.role)).toEqual(["Orin", "Unitree", "ERC"]);
    expect(ranked[0].alreadyUsed).toBe(false);
    expect(ranked[1].alreadyUsed).toBe(true);
    expect(ranked[2].matchesHost).toBe(true);

    const matched = findMatchingBoardPreset(ranked, {
      role: "orin",
      host: "192.168.123.161",
      port: 22,
      username: "unitree",
    });
    expect(matched?.id).toBe("bp-2");

    // Duplicate role names get disambiguated with endpoint, and IPv6 non-22 port uses brackets
    expect(formatPresetEndpoint("fe80::1", 22)).toBe("fe80::1");
    expect(formatPresetEndpoint("fe80::1", 2222)).toBe("[fe80::1]:2222");

    const dupPresets: BoardPresetRecord[] = [
      {
        id: "bp-r1",
        role: "Orin",
        host: "192.168.123.161",
        port: 22,
        username: "root",
        password: "",
        logRoot: "",
        defaultDir: "",
        note: "",
        sortOrder: 0,
        createdAt: "",
        updatedAt: "",
      },
      {
        id: "bp-r2",
        role: "Orin",
        host: "fe80::1",
        port: 2222,
        username: "root",
        password: "",
        logRoot: "",
        defaultDir: "",
        note: "",
        sortOrder: 1,
        createdAt: "",
        updatedAt: "",
      },
    ];
    const dupRanked = rankBoardPresetsForHost(host, [], dupPresets);
    expect(dupRanked.map((p) => p.label)).toEqual([
      "Orin · 192.168.123.161",
      "Orin · [fe80::1]:2222",
    ]);

    // Empty username normalizes to "root" when matching presets
    expect(
      findMatchingBoardPreset(dupRanked, {
        role: "Orin",
        host: "192.168.123.161",
        port: 22,
        username: "",
      })?.id,
    ).toBe("bp-r1");
  });
});
