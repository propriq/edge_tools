import { useRef, useState } from "react";
import { Check, Minus, Plus } from "lucide-react";
import { Popover } from "../../core/Popover";
import {
  LOG_FONT_WEIGHT_PRESETS,
  MONO_FONT_PRESETS,
  normalizeMonoFontId,
} from "../../core/themes";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";

export function LogTypographyPopover() {
  const fontSize = useWorkbenchStore((s) => s.prefs.fontSize);
  const monoFont = useWorkbenchStore((s) => s.monoFont);
  const logFontWeight = useWorkbenchStore((s) => s.logFontWeight);
  const setMonoFont = useWorkbenchStore((s) => s.setMonoFont);
  const setLogFontWeight = useWorkbenchStore((s) => s.setLogFontWeight);
  const updatePrefs = useWorkbenchStore((s) => s.updatePrefs);

  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const activeFontId = normalizeMonoFontId(monoFont);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`pt-tog pt-tog-aa ${open ? "is-on" : ""}`}
        title="调整日志字体、字号与字重"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="pt-aa-glyph">Aa</span>
      </button>

      <Popover
        open={open}
        anchorRef={btnRef}
        onClose={() => setOpen(false)}
        width={252}
        align="right"
      >
        <div className="log-pop-sec">
          <div className="log-pop-row">
            <span className="log-pop-label">字号</span>
            <div className="log-pop-stepper">
              <button
                type="button"
                className="log-pop-step-btn"
                disabled={fontSize <= 10}
                title="减小字号"
                onClick={() => void updatePrefs({ fontSize: Math.max(10, fontSize - 1) })}
              >
                <Minus className="ic xs" />
              </button>
              <span className="log-pop-step-val">{fontSize}px</span>
              <button
                type="button"
                className="log-pop-step-btn"
                disabled={fontSize >= 20}
                title="增大字号"
                onClick={() => void updatePrefs({ fontSize: Math.min(20, fontSize + 1) })}
              >
                <Plus className="ic xs" />
              </button>
            </div>
          </div>

          <div className="log-pop-row">
            <span className="log-pop-label">字重</span>
            <div className="log-pop-seg" role="group" aria-label="日志字重">
              {LOG_FONT_WEIGHT_PRESETS.map((preset) => (
                <button
                  key={preset.value}
                  type="button"
                  className={logFontWeight === preset.value ? "is-on" : ""}
                  onClick={() => setLogFontWeight(preset.value)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="pop-sep" />

        <div className="log-pop-sec">
          <div className="log-pop-sub">等宽字体（三端内置统一渲染）</div>
          <div className="log-pop-fonts">
            {MONO_FONT_PRESETS.map((fp) => {
              const active = activeFontId === fp.id;
              return (
                <button
                  key={fp.id}
                  type="button"
                  className={`log-pop-font-item ${active ? "is-on" : ""}`}
                  title={fp.desc}
                  onClick={() => setMonoFont(fp.id)}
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
