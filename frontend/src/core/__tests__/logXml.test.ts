import { describe, expect, it } from "vitest";
import {
  type LogLineAccessor,
  detectXmlBadgeAtRow,
  extractFirstHttpUrl,
  extractHttpUrlAtOffset,
  extractXmlBlockAtRow,
  findEmbeddedXmlSpan,
  findHttpUrlSpans,
  formatXml,
  hasInlineXmlSyntax,
  inspectStructuredValue,
  isStandaloneXmlLine,
  normalizeSelectedHttpUrl,
  smartMiddleEllipsis,
  tokenizePrettyXml,
  tokenizeXmlInlineSpans,
} from "../logXml";

function makeAccessor(lines: string[]): LogLineAccessor {
  return {
    length: lines.length,
    getLine: (i) => lines[i] ?? "",
  };
}

describe("Log XML detection, tolerant formatting, and inline tokenization", () => {
  const sampleLogLines = [
    "2026-12-21 13:47:31.837 (7635.309s) [        61FDC350]   task_orchestrator.cc:505   INFO| QuadMqttDeliveryOrchestrator: Dequeued task [128493744012920346].",
    "2026-12-21 13:47:31.872 (7635.344s) [        61FDC350]   task_orchestrator.cc:520   INFO| QuadMqttDeliveryOrchestrator: Behavior tree XML:",
    "<?1.0?>",
    '<root BTCPP_format="4">',
    '    <BehaviorTree ID="MainTree">',
    '        <SequenceWithMemory name="delivery_main_sequence">',
    '            <TrackSubtaskStatus name="startupcheck_1_start" action_id="128493755605976614" action_status="1" delay_time="0" cancellable="false"/>',
    '            <SubTree name="follow_1" action_id="128493755652113959" ID="NavigationFollowTree" _autoremap="true" path_direction="true" path_name="11" xml_file="/workspace/map/S2_M3/layout.xml" remote_approval="false" cancellable="true" consistency="false"/>',
    "        </SequenceWithMemory>",
    "    </BehaviorTree>",
    "</root>",
    "2026-12-21 13:47:31.890 (7635.361s) [        61FDC350]   task_orchestrator.cc:530   INFO| Tree parsed ok.",
  ];

  it("detects multi-line BehaviorTree XML only on the block start line and suppresses child buttons", () => {
    const acc = makeAccessor(sampleLogLines);

    expect(detectXmlBadgeAtRow(acc, 0)).toBeNull();
    expect(detectXmlBadgeAtRow(acc, 1)).toBeNull();

    const startBadge = detectXmlBadgeAtRow(acc, 2);
    expect(startBadge).toEqual({
      label: "XML · 9行",
      multiLine: true,
      lineCount: 9,
    });

    // Child lines inside the block must not show duplicate XML buttons
    for (let i = 3; i <= 10; i++) {
      expect(detectXmlBadgeAtRow(acc, i)).toBeNull();
    }
    expect(detectXmlBadgeAtRow(acc, 11)).toBeNull();

    const block = extractXmlBlockAtRow(acc, 2);
    expect(block).not.toBeNull();
    expect(block!.rootTag).toBe("root");
    expect(block!.lineCount).toBe(9);
    expect(block!.closed).toBe(true);
    expect(block!.summary).toBe("XML <root> · 9 行");
  });

  it("tolerates unclosed streaming XML blocks and stops cleanly before the next timestamped log line", () => {
    const partialLines = [
      ...sampleLogLines.slice(0, 8),
      "2026-12-21 13:47:31.900 (7635.371s) [        61FDC350]   task_orchestrator.cc:540   WARN| Interrupted.",
    ];
    const acc = makeAccessor(partialLines);

    const badge = detectXmlBadgeAtRow(acc, 2);
    expect(badge).toEqual({
      label: "XML · 6行",
      multiLine: true,
      lineCount: 6,
    });

    const block = extractXmlBlockAtRow(acc, 2)!;
    expect(block.closed).toBe(false);
    expect(block.summary).toContain("未闭合");
    expect(block.raw).not.toContain("Interrupted");

    const pretty = formatXml(block.raw, { wrapAttributes: true });
    expect(pretty).toContain("<?1.0?>");
    expect(pretty).toContain('<root BTCPP_format="4">');
    expect(pretty).toContain('  <BehaviorTree ID="MainTree">');
    expect(pretty).toContain('      <SubTree\n        name="follow_1"');
    expect(pretty).toContain('        xml_file="/workspace/map/S2_M3/layout.xml"');
  });

  it("formats XML in both attribute-wrapped and compact modes", () => {
    const raw = sampleLogLines.slice(2, 11).join("\n");
    const wrapped = formatXml(raw, { wrapAttributes: true });
    expect(wrapped).toContain('<root BTCPP_format="4">\n  <BehaviorTree ID="MainTree">');
    expect(wrapped).toContain(
      '      <TrackSubtaskStatus\n        name="startupcheck_1_start"\n        action_id="128493755605976614"',
    );
    expect(wrapped).toContain("      />");

    const compact = formatXml(raw, { wrapAttributes: false });
    expect(compact).toContain(
      '      <TrackSubtaskStatus name="startupcheck_1_start" action_id="128493755605976614" action_status="1" delay_time="0" cancellable="false"/>',
    );
    expect(compact).toContain("</root>");
  });

  it("supports embedded single-line XML and ignores C++ templates or comparisons", () => {
    const embedded =
      '2026-12-21 13:47:31.872 INFO| recv xml=<root BTCPP_format="4"><SubTree name="a" id="1" flag="true"/></root> ok';
    const span = findEmbeddedXmlSpan(embedded);
    expect(span).not.toBeNull();
    expect(span!.rootTag).toBe("root");
    expect(embedded.slice(span!.start, span!.end)).toBe(
      '<root BTCPP_format="4"><SubTree name="a" id="1" flag="true"/></root>',
    );

    const acc = makeAccessor([embedded]);
    expect(detectXmlBadgeAtRow(acc, 0)).toEqual({
      label: "XML",
      multiLine: false,
      lineCount: 1,
    });

    // C++ generics & comparisons must never false-positive
    for (const nonXml of [
      "2026-12-21 13:47:31 INFO| std::vector<std::string> items; if (a < b && c > d) return;",
      "2026-12-21 13:47:31 INFO| latency <12ms> ok",
      "2026-12-21 13:47:31 INFO| ptr->value < 100 && x > 0",
    ]) {
      expect(findEmbeddedXmlSpan(nonXml)).toBeNull();
      expect(hasInlineXmlSyntax(nonXml)).toBe(false);
    }
  });

  it("exposes XML badge on filtered single-line standalone tag with many attributes", () => {
    const filteredOnly = [sampleLogLines[7]];
    const acc = makeAccessor(filteredOnly);
    expect(isStandaloneXmlLine(filteredOnly[0])).toBe(true);
    expect(detectXmlBadgeAtRow(acc, 0)).toEqual({
      label: "XML",
      multiLine: false,
      lineCount: 1,
    });
  });

  it("tokenizes inline and pretty XML cleanly including > inside quoted attributes", () => {
    const line = '    <Condition expr="x > 0" name="check_pos" url="https://example.com/a"/>';
    expect(hasInlineXmlSyntax(line)).toBe(true);
    const spans = tokenizeXmlInlineSpans(line);
    expect(spans.some((s) => s.kind === "tag" && line.slice(s.start, s.end) === "Condition")).toBe(true);
    expect(spans.some((s) => s.kind === "attr" && line.slice(s.start, s.end) === "expr")).toBe(true);
    expect(spans.some((s) => s.kind === "val" && line.slice(s.start, s.end) === '"x > 0"')).toBe(true);

    const formatted = formatXml(line, { wrapAttributes: true });
    const tokens = tokenizePrettyXml(formatted);
    expect(tokens.some((t) => t.kind === "tag" && t.text === "Condition")).toBe(true);
    expect(tokens.some((t) => t.kind === "val" && t.text === '"https://example.com/a"')).toBe(true);
  });
});

describe("Long URL, path, and string detection & smart middle ellipsis", () => {
  it("finds HTTP(S) URLs in log lines and trims unbalanced trailing punctuation", () => {
    const line =
      '2026-12-21 13:47:31 INFO| download map (https://oss.example.com/maps/S2_M3/layout.xml?token=abcdef1234567890&sig=xyz), done.';
    const spans = findHttpUrlSpans(line);
    expect(spans.length).toBe(1);
    expect(spans[0].url).toBe(
      "https://oss.example.com/maps/S2_M3/layout.xml?token=abcdef1234567890&sig=xyz",
    );

    expect(extractFirstHttpUrl(line)).toBe(spans[0].url);
    expect(extractHttpUrlAtOffset(line, spans[0].start + 12)).toBe(spans[0].url);
    expect(extractHttpUrlAtOffset(line, 5)).toBeNull();
    expect(normalizeSelectedHttpUrl(` ${spans[0].url}. `)).toBe(spans[0].url);
    expect(normalizeSelectedHttpUrl("not a url")).toBeNull();
  });

  it("applies smart middle ellipsis preserving URL host/tail and path basename", () => {
    const longUrl =
      "https://oss-cn-hangzhou.aliyuncs.com/robot-fleet-prod/maps/building-s2/floor-m3/layout.xml?Expires=1798000000&Signature=AbCdEfGhIjKlMnOpQrStUvWxYz";
    const compactUrl = smartMiddleEllipsis(longUrl, 64);
    expect(compactUrl.length).toBeLessThanOrEqual(64);
    expect(compactUrl).toContain("https://oss-cn-hangzhou.aliyuncs.com");
    expect(compactUrl).toContain("…");
    expect(compactUrl.endsWith("MnOpQrStUvWxYz")).toBe(true);

    const longPath =
      "/workspace/deployments/robot_quad_prod/maps/site_alpha/building_s2/floor_m3/navigation_layout.xml";
    const compactPath = smartMiddleEllipsis(longPath, 56);
    expect(compactPath.length).toBeLessThanOrEqual(56);
    expect(compactPath.startsWith("/workspace/")).toBe(true);
    expect(compactPath.endsWith("/navigation_layout.xml")).toBe(true);
  });

  it("classifies structured values accurately for folding and external browser actions", () => {
    // Short path stays inline without folding
    expect(inspectStructuredValue("/workspace/map/S2_M3/layout.xml")).toBeNull();

    // Short HTTP URL gets copy/open actions without folding
    const shortHttp = inspectStructuredValue("https://robot.local/status");
    expect(shortHttp).not.toBeNull();
    expect(shortHttp!.shouldFold).toBe(false);
    expect(shortHttp!.canOpenExternal).toBe(true);

    // Long HTTP URL gets both smart folding and external open action
    const longHttp = inspectStructuredValue(
      "https://api.example.com/v2/robots/quad-01/workflows/128493744012920346/behavior_tree.xml?auth=very_long_signed_token_1234567890",
    );
    expect(longHttp).not.toBeNull();
    expect(longHttp!.shouldFold).toBe(true);
    expect(longHttp!.canOpenExternal).toBe(true);

    // Non-HTTP scheme URL folds but does not expose external HTTP open
    const longWs = inspectStructuredValue(
      "wss://telemetry.example.com/v1/stream/quad-01/channels/behavior_tree_updates?token=abcdef1234567890",
    );
    expect(longWs).not.toBeNull();
    expect(longWs!.shouldFold).toBe(true);
    expect(longWs!.canOpenExternal).toBe(false);

    // Long opaque string folds cleanly
    const longOpaque = inspectStructuredValue("A".repeat(120));
    expect(longOpaque).not.toBeNull();
    expect(longOpaque!.kind).toBe("long-string");
    expect(longOpaque!.shouldFold).toBe(true);
  });
});
