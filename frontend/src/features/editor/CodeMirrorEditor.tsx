import { useEffect, useRef } from "react";
import { indentWithTab } from "@codemirror/commands";
import { cpp } from "@codemirror/lang-cpp";
import { json } from "@codemirror/lang-json";
import { python } from "@codemirror/lang-python";
import { xml } from "@codemirror/lang-xml";
import { yaml } from "@codemirror/lang-yaml";
import {
  HighlightStyle,
  StreamLanguage,
  syntaxHighlighting,
} from "@codemirror/language";
import { cmake } from "@codemirror/legacy-modes/mode/cmake";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { basicSetup } from "codemirror";
import { readClipboardText } from "../../core/clipboard";
import { isTauriRuntime } from "../../core/ipc";
import { isMacPlatform } from "../../core/terminalHelpers";

interface CodeMirrorEditorProps {
  value: string;
  filePath: string;
  wrap: boolean;
  fontSize: number;
  onChange: (nextValue: string) => void;
}

function detectLanguageExtension(filePath: string): Extension {
  const base = (filePath.split("/").pop() || "").toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) {
    return StreamLanguage.define(dockerFile);
  }
  if (base === "cmakelists.txt" || base.endsWith(".cmake")) {
    return StreamLanguage.define(cmake);
  }
  if (base.endsWith(".json") || base.endsWith(".jsonc")) return json();
  if (base.endsWith(".yaml") || base.endsWith(".yml")) return yaml();
  if (base.endsWith(".py")) return python();
  if (
    base.endsWith(".c") ||
    base.endsWith(".cc") ||
    base.endsWith(".cpp") ||
    base.endsWith(".cxx") ||
    base.endsWith(".h") ||
    base.endsWith(".hpp")
  ) {
    return cpp();
  }
  if (
    base.endsWith(".xml") ||
    base.endsWith(".launch") ||
    base.endsWith(".urdf") ||
    base.endsWith(".xacro") ||
    base.endsWith(".sdf") ||
    base.endsWith(".html")
  ) {
    return xml();
  }
  if (
    base.endsWith(".sh") ||
    base.endsWith(".bash") ||
    base.endsWith(".zsh") ||
    base === ".bashrc" ||
    base === ".zshrc" ||
    base === ".profile"
  ) {
    return StreamLanguage.define(shell);
  }
  if (base.endsWith(".toml")) return StreamLanguage.define(toml);
  if (
    base.endsWith(".ini") ||
    base.endsWith(".conf") ||
    base.endsWith(".cfg") ||
    base.endsWith(".service") ||
    base.endsWith(".properties") ||
    base.endsWith(".env") ||
    base.startsWith(".env.")
  ) {
    return StreamLanguage.define(properties);
  }
  return [];
}

const edgeSyntaxStyle = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword], color: "var(--purple)", fontWeight: "550" },
  { tag: [t.propertyName, t.attributeName, t.tagName], color: "var(--info)" },
  { tag: [t.string, t.special(t.string)], color: "var(--ok)" },
  { tag: [t.number, t.integer, t.float, t.atom, t.bool], color: "var(--warn)" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "var(--fg-3)", fontStyle: "italic" },
  { tag: [t.variableName, t.definition(t.variableName)], color: "var(--fg)" },
  { tag: [t.function(t.variableName), t.typeName, t.className], color: "var(--cyan)" },
  { tag: [t.punctuation, t.bracket, t.separator], color: "var(--fg-2)" },
  { tag: t.invalid, color: "var(--err)", textDecoration: "underline wavy" },
]);

function makeChromeTheme(fontSize: number): Extension {
  return EditorView.theme({
    "&": {
      height: "100%",
      width: "100%",
      backgroundColor: "var(--bg-surface)",
      color: "var(--fg)",
      fontSize: `${fontSize}px`,
      fontFamily: "var(--font-mono)",
    },
    ".cm-scroller": {
      overflow: "auto",
      fontFamily: "var(--font-mono)",
      lineHeight: "1.65",
    },
    ".cm-content": {
      padding: "10px 0 36px",
      caretColor: "var(--accent)",
    },
    ".cm-line": {
      padding: "0 16px 0 12px",
    },
    ".cm-gutters": {
      backgroundColor: "var(--bg-panel)",
      color: "var(--fg-3)",
      borderRight: "1px solid var(--line)",
      userSelect: "none",
      fontVariantNumeric: "tabular-nums",
    },
    ".cm-lineNumbers .cm-gutterElement": {
      padding: "0 10px 0 12px",
      minWidth: "40px",
    },
    ".cm-activeLine": {
      backgroundColor: "var(--bg-hover)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "var(--bg-hover)",
      color: "var(--fg)",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "var(--accent)",
      borderLeftWidth: "1.5px",
    },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
      backgroundColor: "var(--accent-soft)",
    },
    ".cm-selectionMatch": {
      backgroundColor: "var(--q)",
    },
    ".cm-panels": {
      backgroundColor: "var(--bg-panel)",
      color: "var(--fg)",
      borderColor: "var(--line)",
    },
    ".cm-search": {
      fontFamily: "var(--font-ui)",
      fontSize: "12px",
      padding: "6px 10px",
      display: "flex",
      flexWrap: "wrap",
      gap: "6px",
      alignItems: "center",
    },
    ".cm-textfield": {
      backgroundColor: "var(--bg-surface)",
      color: "var(--fg)",
      border: "1px solid var(--line-strong)",
      borderRadius: "6px",
      padding: "3px 8px",
      fontSize: "12px",
      outline: "none",
    },
    ".cm-textfield:focus": {
      borderColor: "var(--accent)",
    },
    ".cm-button": {
      backgroundImage: "none",
      backgroundColor: "var(--bg-surface)",
      color: "var(--fg)",
      border: "1px solid var(--line-strong)",
      borderRadius: "6px",
      padding: "3px 8px",
      fontSize: "11.5px",
      cursor: "pointer",
    },
    ".cm-button:hover": {
      backgroundColor: "var(--bg-hover)",
    },
  });
}

export function CodeMirrorEditor({
  value,
  filePath,
  wrap,
  fontSize,
  onChange,
}: CodeMirrorEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const langCompRef = useRef(new Compartment());
  const wrapCompRef = useRef(new Compartment());
  const themeCompRef = useRef(new Compartment());

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    let disposed = false;
    let lastNativePasteAt = 0;
    let fallbackPasteTimer: number | null = null;
    const mac = isMacPlatform();

    const pasteViaNativeClipboard = (view: EditorView) => {
      void readClipboardText()
        .then((text) => {
          if (disposed || !text || viewRef.current !== view) return;
          view.dispatch(
            view.state.replaceSelection(text),
            { userEvent: "input.paste", scrollIntoView: true },
          );
          view.focus();
        })
        .catch((err) => {
          console.warn("[editor] native clipboard paste failed:", err);
        });
    };

    const nativePasteFallback = EditorView.domEventHandlers({
      paste(event, view) {
        lastNativePasteAt = performance.now();
        if (fallbackPasteTimer !== null) {
          window.clearTimeout(fallbackPasteTimer);
          fallbackPasteTimer = null;
        }
        if (!isTauriRuntime()) return false;
        const nativeText = event.clipboardData?.getData("text/plain") ?? "";
        if (nativeText.length > 0) return false;
        event.preventDefault();
        pasteViaNativeClipboard(view);
        return true;
      },
      keydown(event, view) {
        if (mac || !isTauriRuntime()) return false;
        const key = event.key.toLowerCase();
        const isCtrlV =
          event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          !event.shiftKey &&
          (key === "v" || event.code === "KeyV");
        const isShiftInsert =
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          event.shiftKey &&
          (key === "insert" || event.code === "Insert");
        if (!isCtrlV && !isShiftInsert) return false;

        const pressedAt = performance.now();
        if (fallbackPasteTimer !== null) {
          window.clearTimeout(fallbackPasteTimer);
        }
        fallbackPasteTimer = window.setTimeout(() => {
          fallbackPasteTimer = null;
          if (disposed || lastNativePasteAt >= pressedAt || !view.hasFocus) return;
          pasteViaNativeClipboard(view);
        }, 40);
        return false;
      },
    });

    const state = EditorState.create({
      doc: value,
      extensions: [
        basicSetup,
        keymap.of([indentWithTab]),
        syntaxHighlighting(edgeSyntaxStyle),
        langCompRef.current.of(detectLanguageExtension(filePath)),
        wrapCompRef.current.of(wrap ? EditorView.lineWrapping : []),
        themeCompRef.current.of(makeChromeTheme(fontSize)),
        nativePasteFallback,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: el });
    viewRef.current = view;

    return () => {
      disposed = true;
      if (fallbackPasteTimer !== null) {
        window.clearTimeout(fallbackPasteTimer);
        fallbackPasteTimer = null;
      }
      view.destroy();
      viewRef.current = null;
    };
    // Mount once; updates to value/filePath/wrap/fontSize are dispatched smoothly below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync external document reloads / Undo Changes without destroying editor state
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const cur = view.state.doc.toString();
    if (cur !== value) {
      view.dispatch({
        changes: { from: 0, to: cur.length, insert: value },
      });
    }
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: langCompRef.current.reconfigure(detectLanguageExtension(filePath)),
    });
  }, [filePath]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: wrapCompRef.current.reconfigure(wrap ? EditorView.lineWrapping : []),
    });
  }, [wrap]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompRef.current.reconfigure(makeChromeTheme(fontSize)),
    });
  }, [fontSize]);

  return <div ref={hostRef} className="cm-host" />;
}
