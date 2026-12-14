import { api, isTauriRuntime } from "../../core/ipc";
import type { TransferSlice, WorkbenchSliceCreator } from "../types";

const isTerminalTransfer = (state: string) =>
  state === "done" || state === "failed" || state === "cancelled";

let fileStudioTargetSeq = 0;

export const createTransferSlice: WorkbenchSliceCreator<TransferSlice> = (set) => ({
  transfers: [],
  fileStudioOpen: false,
  fileStudioTarget: null,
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
    set((s) => {
      if (!open) return { fileStudioOpen: false, fileStudioTarget: null };
      const devId = s.activeDeviceId;
      const tw = devId ? s.termWorkspaces[devId] : undefined;
      return {
        fileStudioOpen: true,
        fleetHubOpen: false,
        termWorkspaces:
          devId && tw?.max
            ? { ...s.termWorkspaces, [devId]: { ...tw, max: false } }
            : s.termWorkspaces,
      };
    }),

  openFileStudioAt: (target) =>
    set((s) => {
      const requestId = ++fileStudioTargetSeq;
      const devIds = [s.activeDeviceId, target.deviceId].filter(
        (id): id is string => Boolean(id),
      );
      let nextTermWorkspaces = s.termWorkspaces;
      for (const devId of devIds) {
        const tw = nextTermWorkspaces[devId];
        if (tw?.max) {
          if (nextTermWorkspaces === s.termWorkspaces) {
            nextTermWorkspaces = { ...s.termWorkspaces };
          }
          nextTermWorkspaces[devId] = { ...tw, max: false };
        }
      }
      return {
        fileStudioOpen: true,
        fleetHubOpen: false,
        fileStudioTarget: {
          requestId,
          deviceId: target.deviceId,
          dirPath: target.dirPath,
          selectPath: target.selectPath,
        },
        termWorkspaces: nextTermWorkspaces,
      };
    }),

  clearFileStudioTarget: (requestId) =>
    set((s) => {
      if (!s.fileStudioTarget) return s;
      if (requestId !== undefined && s.fileStudioTarget.requestId !== requestId) return s;
      return { fileStudioTarget: null };
    }),

  setEditorTarget: (target) => set({ editorTarget: target }),
});
