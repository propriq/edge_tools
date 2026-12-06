import { useRef, useState } from "react";
import { Check, Minus, Plus, RotateCcw } from "lucide-react";
import { Popover } from "../../core/Popover";
import {
  LOG_FONT_WEIGHT_PRESETS,
  MONO_FONT_PRESETS,
  normalizeMonoFontId,
} from "../../core/themes";
import {
  MQTT_FOLD_MODE_PRESETS,
  normalizeMqttJsonFoldMode,
  type MqttJsonFoldMode,
} from "./mqttHelpers";

interface MqttTypographyPopoverProps {
  msgFontSize: number;
  railFontSize: number;
  fontWeight: number;
  monoFont: string;
  jsonFoldMode: MqttJsonFoldMode;
  onChangeMsgFontSize: (size: number) => void;
  onChangeRailFontSize: (size: number) => void;
  onChangeFontWeight: (weight: number) => void;
  onChangeMonoFont: (fontId: string) => void;
  onChangeJsonFoldMode: (mode: MqttJsonFoldMode) => void;
  onReset: () => void;
}

export function MqttTypographyPopover({
  msgFontSize,
  railFontSize,
  fontWeight,
  monoFont,
  jsonFoldMode,
  onChangeMsgFontSize,
  onChangeRailFontSize,
  onChangeFontWeight,
  onChangeMonoFont,
  onChangeJsonFoldMode,
  onReset,
}: MqttTypographyPopoverProps) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const activeFontId = normalizeMonoFontId(monoFont);
  const activeFoldMode = normalizeMqttJsonFoldMode(jsonFoldMode);
  const activeFoldPreset =
    MQTT_FOLD_MODE_PRESETS.find((p) => p.id === activeFoldMode) || MQTT_FOLD_MODE_PRESETS[0];
  const isCustom =
    msgFontSize !== 12 ||
    railFontSize !== 12 ||
    fontWeight !== 400 ||
    activeFontId !== "default" ||
    activeFoldMode !== "smart";

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`mq-hbtn mq-aa-btn ${open ? "is-on" : ""}`}
        title="调整消息区与左侧管理区的字体、字号与字重 (⌘+ / ⌘- / ⌘0)"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="mq-aa-glyph">Aa</span>
      </button>

      <Popover
        open={open}
        anchorRef={btnRef}
        onClose={() => setOpen(false)}
        width={264}
        align="right"
      >
        <div className="log-pop-sec">
          <div className="log-pop-row">
            <span className="log-pop-label">消息字号</span>
            <div className="log-pop-stepper">
              <button
                type="button"
                className="log-pop-step-btn"
                disabled={msgFontSize <= 10}
                title="减小消息字号"
                onClick={() => onChangeMsgFontSize(Math.max(10, msgFontSize - 1))}
              >
                <Minus className="ic xs" />
              </button>
              <span className="log-pop-step-val">{msgFontSize}px</span>
              <button
                type="button"
                className="log-pop-step-btn"
                disabled={msgFontSize >= 20}
                title="增大消息字号"
                onClick={() => onChangeMsgFontSize(Math.min(20, msgFontSize + 1))}
              >
                <Plus className="ic xs" />
              </button>
            </div>
          </div>

          <div className="log-pop-row">
            <span className="log-pop-label">侧栏管理区</span>
            <div className="log-pop-stepper">
              <button
                type="button"
                className="log-pop-step-btn"
                disabled={railFontSize <= 10}
                title="减小左侧管理区字号"
                onClick={() => onChangeRailFontSize(Math.max(10, railFontSize - 1))}
              >
                <Minus className="ic xs" />
              </button>
              <span className="log-pop-step-val">{railFontSize}px</span>
              <button
                type="button"
                className="log-pop-step-btn"
                disabled={railFontSize >= 18}
                title="增大左侧管理区字号"
                onClick={() => onChangeRailFontSize(Math.min(18, railFontSize + 1))}
              >
                <Plus className="ic xs" />
              </button>
            </div>
          </div>

          <div className="log-pop-row">
            <span className="log-pop-label">消息字重</span>
            <div className="log-pop-seg" role="group" aria-label="消息字重">
              {LOG_FONT_WEIGHT_PRESETS.map((preset) => (
                <button
                  key={preset.value}
                  type="button"
                  className={fontWeight === preset.value ? "is-on" : ""}
                  onClick={() => onChangeFontWeight(preset.value)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          <div className="log-pop-row">
            <span className="log-pop-label">JSON 折叠</span>
            <div className="log-pop-seg" role="group" aria-label="JSON 折叠策略">
              {MQTT_FOLD_MODE_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={activeFoldMode === preset.id ? "is-on" : ""}
                  title={preset.desc}
                  onClick={() => onChangeJsonFoldMode(preset.id)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>
          <div className="mq-fold-hint">{activeFoldPreset.desc}</div>
        </div>

        <div className="pop-sep" />

        <div className="log-pop-sec">
          <div className="mq-typo-head">
            <span className="log-pop-sub">等宽字体（三端内置统一渲染）</span>
            {isCustom && (
              <button
                type="button"
                className="mq-typo-reset"
                title="恢复默认字号与字体"
                onClick={onReset}
              >
                <RotateCcw className="ic xs" />
                <span>重置</span>
              </button>
            )}
          </div>
          <div className="log-pop-fonts">
            {MONO_FONT_PRESETS.map((fp) => {
              const active = activeFontId === fp.id;
              return (
                <button
                  key={fp.id}
                  type="button"
                  className={`log-pop-font-item ${active ? "is-on" : ""}`}
                  title={fp.desc}
                  onClick={() => onChangeMonoFont(fp.id)}
                >
                  <span className="log-pop-font-name" style={{ fontFamily: fp.family }}>
                    {fp.name}
                  </span>
                  <span className="log-pop-font-meta">
                    <span className="log-pop-font-sample" style={{ fontFamily: fp.family }}>
                      01:23
                    </span>
                    {active && <Check className="ic xs" />}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </Popover>
    </>
  );
}
