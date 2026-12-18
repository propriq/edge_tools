import { create } from "zustand";
import type { FileEndpoint, FileEntry } from "../../core/types";

export interface PreviewCallbacks {
  /** Optional action to transfer this file to the opposite FileStudio pane. */
  onTransferToOther?: (path: string) => void;
  /** Optional label for the transfer button tooltip (e.g. "发送到左侧" / "下载到本地"). */
  transferLabel?: string;
  /** Optional action to extract an archive in place (explicit button only, never on double click). */
  onExtractArchive?: (path: string) => void;
  /** Optional action to open file in RemoteEditorDrawer. */
  onOpenEditor?: (endpoint: FileEndpoint, label: string, path: string) => void;
}

export interface PreviewOpenRequest {
  endpoint: FileEndpoint;
  endpointLabel: string;
  entry: FileEntry;
  /** Sibling non-directory entries in the same folder for Up/Down Quick Look cycling. */
  siblings?: FileEntry[];
  callbacks?: PreviewCallbacks;
}

interface PreviewStoreState {
  open: boolean;
  endpoint: FileEndpoint | null;
  endpointLabel: string;
  entry: FileEntry | null;
  siblings: FileEntry[];
  callbacks: PreviewCallbacks;
  openPreview: (req: PreviewOpenRequest) => void;
  stepPreview: (delta: -1 | 1) => void;
  closePreview: () => void;
}

export const usePreviewStore = create<PreviewStoreState>((set, get) => ({
  open: false,
  endpoint: null,
  endpointLabel: "",
  entry: null,
  siblings: [],
  callbacks: {},

  openPreview: ({ endpoint, endpointLabel, entry, siblings, callbacks }) => {
    const filteredSiblings = (siblings ?? [entry]).filter((e) => !e.isDir);
    const hasCurrent = filteredSiblings.some((e) => e.path === entry.path);
    set({
      open: true,
      endpoint,
      endpointLabel,
      entry,
      siblings: hasCurrent ? filteredSiblings : [entry, ...filteredSiblings],
      callbacks: callbacks ?? {},
    });
  },

  stepPreview: (delta) => {
    const { open, entry, siblings } = get();
    if (!open || !entry || siblings.length <= 1) return;
    const idx = siblings.findIndex((s) => s.path === entry.path);
    if (idx < 0) return;
    const nextIdx = (idx + delta + siblings.length) % siblings.length;
    const nextEntry = siblings[nextIdx];
    if (nextEntry) {
      set({ entry: nextEntry });
    }
  },

  closePreview: () => set({ open: false }),
}));
