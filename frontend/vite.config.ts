import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/**
 * Build-time guardrail: esbuild's `minifySyntax` corrupts `@xterm/xterm@6.0.0`'s
 * `InputHandler.requestMode` (DECRQM) from `let r; ... (r ||= {})` into
 * `(void 0 || (r = {}))` without declaring `r`, throwing `ReferenceError` in strict ESM
 * and freezing Vim / Neovim / tmux immediately on startup.
 */
function guardXtermDecrqm(): Plugin {
  return {
    name: "guard-xterm-decrqm",
    generateBundle(_options, bundle) {
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type !== "chunk" || !fileName.includes("terminal-xterm")) continue;
        if (/void\s+0\s*\|\|\s*\([A-Za-z0-9_$]+\s*=\s*\{\}\)/.test(output.code)) {
          this.error(
            `Detected corrupted DECRQM enum init in ${fileName}: esbuild minifySyntax stripped a local declaration inside xterm InputHandler.requestMode, which freezes Vim. Keep esbuild.minifySyntax = false.`,
          );
        }
      }
    },
  };
}

function appManualChunks(id: string): string | undefined {
  if (id.includes("/node_modules/@xterm/")) {
    return "terminal-xterm";
  }
  if (
    id.includes("/node_modules/@codemirror/") ||
    id.includes("/node_modules/@lezer/") ||
    id.includes("/node_modules/codemirror/")
  ) {
    return "editor-codemirror";
  }
  if (id.includes("/node_modules/zod/")) {
    return "validation";
  }
  return undefined;
}

export default defineConfig({
  clearScreen: false,
  esbuild: {
    // CRITICAL: NEVER enable `minifySyntax` (or default full esbuild minify) with `@xterm/xterm@6.0.0`!
    // esbuild's syntax minifier strips `let r;` while leaving `(void 0 || (r = {}))` inside
    // `InputHandler.requestMode` (DECRQM), throwing `ReferenceError` in strict ESM and permanently
    // freezing Vim / Neovim / tmux on startup. Keep `minifySyntax: false` & `minifyIdentifiers: false`.
    minifyIdentifiers: false,
    minifySyntax: false,
    minifyWhitespace: true,
  },
  build: {
    minify: "esbuild",
    rollupOptions: {
      output: {
        manualChunks: appManualChunks
      }
    }
  },
  plugins: [react(), guardXtermDecrqm()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8765",
        ws: true
      }
    }
  }
});
