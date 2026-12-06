import { api, isTauriRuntime } from "../../core/ipc";
import type { TransferSlice, WorkbenchSliceCreator } from "../types";

const isTerminalTransfer = (state: string) =>
  state === "done" || state === "failed" || state === "cancelled";

export const createTransferSlice: WorkbenchSliceCreator<TransferSlice> = (set) => ({
  transfers: [],
  fileStudioOpen: false,
  editorTarget: null,

  upsertTransferJob: (job) => {
    set((s) => {
      const idx = s.transfers.findIndex((j) => j.id === job.id);
      const next = [...s.transfers];
      if (idx >= 0) next[idx] = job;
      else next.unshift(job);
      return { transfers: next.slice(0, 80) };
    });
  },

  dismissTransferJob: (jobId) => {
    set((s) => ({
      transfers: s.transfers.filter((j) => j.id !== jobId || !isTerminalTransfer(j.state)),
    }));
    if (isTauriRuntime()) {
      void api.dismissTransfer(jobId).catch(() => {});
    }
  },

  clearFinishedTransfers: () => {
    set((s) => ({
      transfers: s.transfers.filter((j) => !isTerminalTransfer(j.state)),
    }));
    if (isTauriRuntime()) {
      void api.clearFinishedTransfers().catch(() => {});
    }
  },

  setFileStudioOpen: (open) =>
    set((s) => ({
      fileStudioOpen: open,
      fleetHubOpen: open ? false : s.fleetHubOpen,
    })),
  setEditorTarget: (target) => set({ editorTarget: target }),
});
