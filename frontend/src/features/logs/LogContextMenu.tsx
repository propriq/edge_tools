import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Copy, ExternalLink, Radio } from "lucide-react";
import { smartMiddleEllipsis } from "../../core/logXml";

export interface LogContextMenuState {
  x: number;
  y: number;
  mqttTopic: string | null;
  httpUrl: string | null;
  selectedText: string;
  selectedLinesCount: number;
  lineText: string;
}

interface LogContextMenuProps {
  menu: LogContextMenuState;
  onClose: () => void;
  onAddMqttTopic: (topic: string) => void;
  onOpenExternalUrl: (url: string) => void;
  onCopyText: (text: string, label: string) => void;
  onCopySelectedLines: () => void;
}

export function LogContextMenu({
  menu,
  onClose,
  onAddMqttTopic,
  onOpenExternalUrl,
  onCopyText,
  onCopySelectedLines,
}: LogContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [pos, setPos] = useState({ left: menu.x, top: menu.y });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const left = Math.max(pad, Math.min(menu.x, window.innerWidth - rect.width - pad));
    const top = Math.max(pad, Math.min(menu.y, window.innerHeight - rect.height - pad));
    setPos({ left, top });
  }, [menu.x, menu.y]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current?.contains(e.target as Node)) return;
      onCloseRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    const onResize = () => onCloseRef.current();
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  return createPortal(
    <div
      ref={ref}
      className="ctx log-ctx"
      style={{ left: pos.left, top: pos.top }}
      role="menu"
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.mqttTopic && (
        <>
          <div className="ctx-head log-ctx-topic" title={menu.mqttTopic}>
            {menu.mqttTopic}
          </div>
          <button
            type="button"
            className="ctx-item is-accent"
            onClick={() => {
              const topic = menu.mqttTopic!;
              onClose();
              onAddMqttTopic(topic);
            }}
          >
            <Radio className="ic xs" />
            <span>添加到 MQTT 订阅</span>
          </button>
          <button
            type="button"
            className="ctx-item"
            onClick={() => {
              const topic = menu.mqttTopic!;
              onClose();
              onCopyText(topic, "Topic");
            }}
          >
            <Copy className="ic xs" />
            <span>复制此 Topic</span>
          </button>
          <div className="ctx-sep" />
        </>
      )}

      {menu.httpUrl && (
        <>
          <div className="ctx-head log-ctx-topic" title={menu.httpUrl}>
            {smartMiddleEllipsis(menu.httpUrl, 48)}
          </div>
          <button
            type="button"
            className="ctx-item is-accent"
            onClick={() => {
              const url = menu.httpUrl!;
              onClose();
              onOpenExternalUrl(url);
            }}
          >
            <ExternalLink className="ic xs" />
            <span>在浏览器打开链接</span>
          </button>
          <button
            type="button"
            className="ctx-item"
            onClick={() => {
              const url = menu.httpUrl!;
              onClose();
              onCopyText(url, "链接地址");
            }}
          >
            <Copy className="ic xs" />
            <span>复制链接</span>
          </button>
          <div className="ctx-sep" />
        </>
      )}

      {menu.selectedText ? (
        <button
          type="button"
          className="ctx-item"
          onClick={() => {
            const text = menu.selectedText;
            onClose();
            onCopyText(text, "选中文字");
          }}
        >
          <Copy className="ic xs" />
          <span>复制选中文字</span>
        </button>
      ) : menu.selectedLinesCount >= 2 ? (
        <button
          type="button"
          className="ctx-item"
          onClick={() => {
            onClose();
            onCopySelectedLines();
          }}
        >
          <Copy className="ic xs" />
          <span>复制已选 {menu.selectedLinesCount} 行</span>
        </button>
      ) : menu.lineText ? (
        <button
          type="button"
          className="ctx-item"
          onClick={() => {
            const text = menu.lineText;
            onClose();
            onCopyText(text, "当前行");
          }}
        >
          <Copy className="ic xs" />
          <span>复制此行</span>
        </button>
      ) : null}
    </div>,
    document.body,
  );
}
