import { describe, expect, it } from "vitest";
import {
  AT_BOTTOM_PX,
  createScrollFollowTracker,
  decideScrollEventAction,
  decideWheelFollowAction,
} from "../logScrollFollow";
import type { MqttBrokerRecord, MqttMessageRecord } from "../types";
import {
  analyzePublishPayload,
  buildBrokerCloneName,
  buildCompositeMutedKeys,
  buildTopicPrefixSuggestions,
  computeChangedLineIndices,
  computeMqttTypographyMetrics,
  countTemplateVars,
  defaultPortForTransport,
  exportMessagesToText,
  extractCorrelationId,
  extractMqttTopicAtOffset,
  filterMessagesByStreamTarget,
  findCorrelatedMessageSeqs,
  formatBrokerEndpoint,
  formatMqttDateTime,
  formatMqttTime,
  formatPeriodicInterval,
  formatPublishJson,
  generateRandomClientId,
  getFormattedPayloadCached,
  getLaneLabel,
  getLaneShortCode,
  getMqttFormatCacheStats,
  getMqttLineFoldLimit,
  makeSubtopicKey,
  mergeSavedBroker,
  normalizeSelectedMqttTopic,
  pushPublishHistory,
  removeBrokerFromList,
  resolveDefaultBroker,
  resolveEffectiveBrokerId,
  shouldSkipMqttDiff,
  validateMqttTopicFilter,
} from "../../features/mqtt/mqttHelpers";

function makeMsg(overrides: Partial<MqttMessageRecord>): MqttMessageRecord {
  return {
    seq: 1,
    groupId: "g1",
    direction: "up",
    subtopic: "ack",
    topic: "/device/go2/ack",
    payload: "{}",
    isBinary: false,
    isJson: true,
    qos: 0,
    retain: false,
    sizeBytes: 2,
    timestampMs: 1000,
    ...overrides,
  };
}

describe("MQTT Topic Selection, JSON Diff & Bidirectional Correlation Helpers", () => {
  it("normalizes selected log topics, builds /# prefix candidates, and highlights changed JSON lines", () => {
    expect(
      normalizeSelectedMqttTopic("'/device/acme/robot-v1/SN000001/heartbeat',"),
    ).toBe("/device/acme/robot-v1/SN000001/heartbeat");
    expect(normalizeSelectedMqttTopic("mqtt://10.0.0.108:1883")).toBeNull();
    expect(normalizeSelectedMqttTopic("plain words with spaces")).toBeNull();

    const suggestions = buildTopicPrefixSuggestions(
      "/device/acme/robot-v1/SN000001/heartbeat",
    );
    expect(suggestions[0]?.filter).toBe(
      "/device/acme/robot-v1/SN000001/#",
    );
    expect(suggestions[0]?.recommended).toBe(true);

    // Key-aware diff catches changed values even if the new value appeared under another key
    const prev = JSON.stringify({ code: 0, state: "idle", zoom: 1, backup: 2 }, null, 2);
    const curr = JSON.stringify({ code: 0, state: "running", zoom: 2, backup: 2 }, null, 2);
    const diff = computeChangedLineIndices(curr, prev);
    expect(diff.size).toBe(2);
    expect(diff.has(2)).toBe(true);
    expect(diff.has(3)).toBe(true);
  });

  it("correlates opposite-direction messages by reqId first and falls back to timestamp window", () => {
    const downWithReq = makeMsg({
      seq: 10,
      direction: "down",
      timestampMs: 5000,
      payload: '{"reqId":"r-99","cmd":"zoom"}',
    });
    const upList = [
      makeMsg({ seq: 11, timestampMs: 5100, payload: '{"seq":1,"cpu":20}' }),
      makeMsg({ seq: 12, timestampMs: 5400, payload: '{"reqId":"r-99","code":0}' }),
      makeMsg({ seq: 13, timestampMs: 12000, payload: '{"reqId":"r-100","code":0}' }),
    ];

    expect(extractCorrelationId(downWithReq.payload)).toBe("r-99");
    const byReq = findCorrelatedMessageSeqs(downWithReq, upList);
    expect(Array.from(byReq)).toEqual([12]);

    const downNoReq = makeMsg({
      seq: 20,
      direction: "down",
      timestampMs: 5000,
      payload: '{"action":"ping"}',
    });
    const byWindow = findCorrelatedMessageSeqs(downNoReq, upList, 1000);
    expect(Array.from(byWindow)).toEqual([11, 12]);
  });

  it("builds composite muted/pinned keys, caches formatted JSON, and deduplicates publish history", () => {
    const keys = buildCompositeMutedKeys(
      { g1: ["heartbeat"], g2: ["debug"] },
      [makeSubtopicKey("g1", "status"), makeSubtopicKey("g2", "pose")],
      ["g1"],
    );
    expect(keys.sort()).toEqual([makeSubtopicKey("g1", "heartbeat"), makeSubtopicKey("g1", "status")].sort());

    const f1 = getFormattedPayloadCached("k-1", '{"a":1,"b":2}', false, true);
    const f2 = getFormattedPayloadCached("k-1", '{"a":1,"b":2}', false, true);
    expect(f1).toBe(f2);
    expect(f1.isJsonFmt).toBe(true);
    expect(f1.lines.length).toBe(4);

    const h1 = pushPublishHistory([], {
      topic: "/platform/cmd",
      payload: '{"cmd":"a"}',
      qos: 0,
      retain: false,
      sentAtMs: 100,
    });
    const h2 = pushPublishHistory(h1, {
      topic: "/platform/cmd",
      payload: '{"cmd":"a"}',
      qos: 0,
      retain: false,
      sentAtMs: 200,
    });
    expect(h2.length).toBe(1);
    expect(h2[0].sentAtMs).toBe(200);
  });

  it("validates MQTT topic filters, formats broker endpoints, generates client IDs, and exports JSONL", () => {
    expect(validateMqttTopicFilter("/robot/sn01/#")).toBeNull();
    expect(validateMqttTopicFilter("/robot/+/state")).toBeNull();
    expect(validateMqttTopicFilter("")).not.toBeNull();
    expect(validateMqttTopicFilter("/robot/#/state")).not.toBeNull();
    expect(validateMqttTopicFilter("/robot/a#")).not.toBeNull();
    expect(validateMqttTopicFilter("/robot/a+b/state")).not.toBeNull();

    expect(defaultPortForTransport("tcp")).toBe(1883);
    expect(defaultPortForTransport("tls")).toBe(8883);
    expect(defaultPortForTransport("ws")).toBe(8083);
    expect(defaultPortForTransport("wss")).toBe(8084);

    expect(
      formatBrokerEndpoint({
        transport: "wss",
        useTls: true,
        host: "broker.local",
        port: 8084,
        wsPath: "mqtt",
      }),
    ).toBe("wss://broker.local:8084/mqtt");
    expect(
      formatBrokerEndpoint({
        transport: "tcp",
        useTls: false,
        host: "10.0.0.108",
        port: 1883,
        wsPath: "/mqtt",
      }),
    ).toBe("mqtt://10.0.0.108:1883");

    const cid = generateRandomClientId("edge");
    expect(cid).toMatch(/^edge-[a-z0-9]{6}$/);

    expect(buildBrokerCloneName("测试场 Broker", new Set(["测试场 Broker"]))).toBe("测试场 Broker 副本");
    expect(
      buildBrokerCloneName("测试场 Broker", new Set(["测试场 Broker", "测试场 Broker 副本"])),
    ).toBe("测试场 Broker 副本 2");

    expect(getLaneLabel("down")).toBe("通道 A");
    expect(getLaneLabel("up")).toBe("通道 B");
    expect(getLaneShortCode("down")).toBe("A");
    expect(getLaneShortCode("up")).toBe("B");

    const jsonl = exportMessagesToText(
      [makeMsg({ seq: 1, direction: "down", topic: "/robot/cmd", payload: '{"ok":true}' })],
      "jsonl",
    );
    const parsed = JSON.parse(jsonl);
    expect(parsed.channel).toBe("A");
    expect(parsed.topic).toBe("/robot/cmd");
    expect(parsed.payload).toEqual({ ok: true });

    const line = '[INFO] publish topic=/robot/model/sn01/state "ack": "/robot/model/sn01/ack", url=https://a.com/x';
    expect(extractMqttTopicAtOffset(line, line.indexOf("sn01/state"))).toBe("/robot/model/sn01/state");
    expect(extractMqttTopicAtOffset(line, line.indexOf("sn01/ack"))).toBe("/robot/model/sn01/ack");
    expect(extractMqttTopicAtOffset(line, line.indexOf("a.com"))).toBeNull();
    expect(extractMqttTopicAtOffset("recv topic:/robot/sn02/cmd ok", 16)).toBe("/robot/sn02/cmd");
    expect(extractMqttTopicAtOffset("[INFO] plain text", 8)).toBeNull();
  });

  it("strictly isolates selected subtopic messages and computes deterministic scaled typography metrics", () => {
    const mixed: MqttMessageRecord[] = [
      makeMsg({ seq: 1, groupId: "g1", subtopic: "heartbeat" }),
      makeMsg({ seq: 2, groupId: "g1", subtopic: "state" }),
      makeMsg({ seq: 3, groupId: "g2", subtopic: "state" }),
      makeMsg({ seq: 4, groupId: "g1", subtopic: "state/detail" }),
    ];

    const onlyStateG1 = filterMessagesByStreamTarget(mixed, ["g1"], "state", []);
    expect(onlyStateG1.map((m) => m.seq)).toEqual([2]);

    const groupG1Unmuted = filterMessagesByStreamTarget(
      mixed,
      ["g1"],
      null,
      [makeSubtopicKey("g1", "heartbeat")],
    );
    expect(groupG1Unmuted.map((m) => m.seq)).toEqual([2, 4]);

    const m12 = computeMqttTypographyMetrics(12, 12);
    const m18 = computeMqttTypographyMetrics(18, 16);
    expect(m12.msgFontSize).toBe(12);
    expect(m12.railFontSize).toBe(12);
    expect(m12.entryChromeHeight).toBe(m12.metaHeight + m12.footHeight + 19);
    expect(m18.lineHeight).toBeGreaterThan(m12.lineHeight);
    expect(m18.railRowHeight).toBeGreaterThan(m12.railRowHeight);
    expect(m18.entryChromeHeight).toBe(m18.metaHeight + m18.footHeight + 19);

    const clamped = computeMqttTypographyMetrics(99, 4);
    expect(clamped.msgFontSize).toBe(20);
    expect(clamped.railFontSize).toBe(10);

    const ts = new Date(2026, 4, 1, 9, 5, 3, 42).getTime();
    expect(formatMqttTime(ts)).toBe("09:05:03.042");
    expect(formatMqttDateTime(ts)).toBe("2026-05-01 09:05:03.042");
  });

  it("freezes MQTT pane follow immediately on upward scroll and only resumes at the true bottom", () => {
    const tracker = createScrollFollowTracker();

    // Upward wheel immediately pauses follow (so stream freezes before content shifts)
    expect(
      decideWheelFollowAction(tracker, {
        following: true,
        deltaX: 0,
        deltaY: -12,
        distFromBottom: 0,
        canScroll: true,
        now: 100,
      }),
    ).toBe("pause");

    // Scrolling downward while still 24px above bottom (inside 32px bottom padding) must NOT resume
    expect(
      decideScrollEventAction(tracker, {
        following: false,
        autoScrolling: false,
        curTop: 476,
        prevTop: 420,
        expectedScrollTop: 500,
        distFromBottom: 24,
        canScroll: true,
      }),
    ).toBe("none");

    // Dragging scrollbar upward during programmatic pinToBottom still pauses immediately
    expect(
      decideScrollEventAction(tracker, {
        following: true,
        autoScrolling: true,
        curTop: 480,
        prevTop: 500,
        expectedScrollTop: 500,
        distFromBottom: 20,
        canScroll: true,
      }),
    ).toBe("pause");

    // Reaching true bottom (<= AT_BOTTOM_PX) resumes follow
    expect(
      decideScrollEventAction(tracker, {
        following: false,
        autoScrolling: false,
        curTop: 499,
        prevTop: 480,
        expectedScrollTop: 500,
        distFromBottom: AT_BOTTOM_PX,
        canScroll: true,
      }),
    ).toBe("resume");
  });

  it("skips diff on large/truncated payloads and enforces byte-bounded LRU format cache", () => {
    const truncatedMsg = makeMsg({
      seq: 9001,
      payload: '{"status":"ok","points":["…"]}',
      sizeBytes: 380_000,
      payloadTruncated: true,
    });
    expect(shouldSkipMqttDiff(truncatedMsg, '{"status":"ok"}')).toBe(true);

    const smallMsg = makeMsg({
      seq: 9002,
      payload: '{"status":"ok"}',
      sizeBytes: 15,
    });
    expect(shouldSkipMqttDiff(smallMsg, '{"status":"idle"}')).toBe(false);

    // Push ~6MB of distinct payloads through LRU cache and verify heap budget stays bounded (<= 4MB)
    const chunk = `{"pad":"${"x".repeat(20_000)}"}`;
    for (let i = 0; i < 180; i++) {
      getFormattedPayloadCached(`lru-test-${i}:${chunk.length}`, chunk, false, true);
    }
    const stats = getMqttFormatCacheStats();
    expect(stats.entries).toBeGreaterThan(10);
    expect(stats.bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
  });

  it("keeps ordinary multi-field heartbeat JSON fully expanded while smart-folding only oversized arrays/strings", () => {
    // 1. Typical 60+ line heartbeat frame must NOT fold any fields or exceed smart line limit
    const heartbeat = JSON.stringify({
      data: {
        errorList: [],
        robot: {
          battery: 87,
          charge: true,
          emergency: 16,
          mode: 2,
          obstacle: false,
          runningState: 0,
          speedMode: 13,
          unitreeState: 2,
        },
        sensorDevice: {
          "TEMP-01": [{ id: 1, val: 26.5, ok: true }],
          "GAS-01": [{ id: 2, val: 0.01, ok: true }],
          "HUM-01": [{ id: 3, val: 48.2, ok: true }],
        },
      },
      timestamp: 1733284947001,
    });
    const hbSmart = getFormattedPayloadCached("hb-1", heartbeat, false, true, true);
    expect(hbSmart.foldedFields).toEqual([]);
    expect(hbSmart.lines.length).toBeGreaterThan(25);
    expect(hbSmart.lines.length).toBeLessThan(getMqttLineFoldLimit("smart"));

    // 2. Payload with oversized `cloud` array and base64 `image` folds ONLY those fields
    const mixed = JSON.stringify({
      battery: 90,
      mode: 2,
      cloud: Array.from({ length: 200 }, (_, i) => i),
      image: `data:image/jpeg;base64,${"A".repeat(400)}`,
      ok: true,
    });
    const smart = getFormattedPayloadCached("mixed-1", mixed, false, true, true);
    expect(smart.foldedFields).toEqual(["cloud", "image"]);
    expect(smart.formatted).toContain('"battery": 90');
    expect(smart.formatted).toContain('"ok": true');
    expect(smart.formatted).toContain("共 200 项");
    expect(smart.formatted).toContain("共 423 字符");

    // 3. Uncompacted ("all" / expanded) view preserves every element
    const full = getFormattedPayloadCached("mixed-1", mixed, false, true, false);
    expect(full.foldedFields).toEqual([]);
    expect(full.lines.length).toBeGreaterThan(200);
    expect(getMqttLineFoldLimit("all")).toBe(Number.POSITIVE_INFINITY);
    expect(getMqttLineFoldLimit("compact")).toBe(20);
  });

  it("resolves default broker for new devices and keeps exactly one default across save/delete", () => {
    const mk = (id: string, name: string, isDefault = false): MqttBrokerRecord => ({
      id,
      name,
      host: "10.0.0.1",
      port: 1883,
      clientId: "",
      protocolVersion: "3.1.1",
      transport: "tcp",
      wsPath: "/mqtt",
      username: "",
      hasPassword: false,
      useTls: false,
      tlsInsecure: false,
      caCertPath: "",
      clientCertPath: "",
      clientKeyPath: "",
      viaDeviceSsh: false,
      keepAliveSecs: 30,
      cleanSession: true,
      isDefault,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    });

    const a = mk("b1", "Alpha", false);
    const b = mk("b2", "Beta", true);
    const c = mk("b3", "Gamma", false);

    // Unbound (new) device prefers the explicit default broker instead of index 0
    expect(resolveDefaultBroker([a, b, c])?.id).toBe("b2");
    expect(resolveEffectiveBrokerId(null, [a, b, c])).toBe("b2");
    expect(resolveEffectiveBrokerId("deleted-id", [a, b, c])).toBe("b2");
    // Device with an explicit valid binding keeps its chosen broker
    expect(resolveEffectiveBrokerId("b3", [a, b, c])).toBe("b3");

    // Saving a new non-default broker does not steal default from Beta
    const d = mk("b4", "Delta", false);
    const afterAddNonDefault = mergeSavedBroker([a, b, c], d);
    expect(afterAddNonDefault.filter((x) => x.isDefault).map((x) => x.id)).toEqual(["b2"]);

    // Saving a broker with isDefault = true clears previous default
    const afterPromote = mergeSavedBroker(afterAddNonDefault, { ...c, isDefault: true });
    expect(afterPromote.filter((x) => x.isDefault).map((x) => x.id)).toEqual(["b3"]);

    // Deleting the default broker falls back to promoting the first remaining broker
    const afterDeleteDefault = removeBrokerFromList(afterPromote, "b3");
    expect(afterDeleteDefault.filter((x) => x.isDefault).map((x) => x.id)).toEqual(["b1"]);
  });

  it("validates, formats, minifies, and counts dynamic template variables in MQTT publish payloads", () => {
    expect(formatPeriodicInterval(100)).toBe("100ms");
    expect(formatPeriodicInterval(1000)).toBe("1s");
    expect(formatPeriodicInterval(1500)).toBe("1.5s");
    expect(formatPeriodicInterval(60_000)).toBe("1m");

    const tpl = '{"type":"hb","seq":{{seq}},"ts":{{ts_ms}},"reqId":"{{uuid}}","at":"{{iso}}"}';
    expect(countTemplateVars(tpl)).toBe(4);
    expect(countTemplateVars('{"lit":"{{","seq":{{seq}}}')).toBe(1);
    expect(countTemplateVars('{"keep":"{{unknown}}"}')).toBe(0);

    const analysis = analyzePublishPayload(tpl);
    expect(analysis.kind).toBe("ok");
    expect(analysis.varCount).toBe(4);
    expect(analysis.bytes).toBeGreaterThan(50);

    // Unquoted string tokens ({{uuid}} / {{iso}}), numeric tokens in key position,
    // or partial numbers like 0.{{seq}} must fail JSON validation
    expect(analyzePublishPayload('{"reqId": {{uuid}}}').kind).toBe("err");
    expect(analyzePublishPayload('{{{seq}}: 1}').kind).toBe("err");
    expect(analyzePublishPayload('{"temp": 0.{{seq}}}').kind).toBe("err");
    expect(analyzePublishPayload('{"seq": "{{seq}}"}').kind).toBe("ok");

    // Scientific notation near MAX_SAFE_INTEGER and large arrays of bare {{seq}} never collide or hang
    const sci = '{"v":9.0071992547401e15,"s":{{seq}}}';
    const sciMin = formatPublishJson(sci, true);
    expect(sciMin.valid).toBe(true);
    expect(sciMin.formatted).toBe(sci);

    const manySeq = `[9007199254740992,${Array.from({ length: 1000 }, () => "{{seq}}").join(",")}]`;
    expect(analyzePublishPayload(manySeq).kind).toBe("ok");
    const manyMin = formatPublishJson(manySeq, true);
    expect(manyMin.valid).toBe(true);
    expect(manyMin.formatted).toBe(manySeq);

    const pretty = formatPublishJson(tpl, false);
    expect(pretty.valid).toBe(true);
    expect(pretty.formatted).toContain('"seq": {{seq}}');
    expect(pretty.formatted).toContain('"ts": {{ts_ms}}');
    expect(pretty.formatted).toContain('"reqId": "{{uuid}}"');

    const minified = formatPublishJson(pretty.formatted, true);
    expect(minified.valid).toBe(true);
    expect(minified.formatted).toBe(tpl);
  });
});
