/**
 * Background upload state for chat attachments (PDF/image → Papr Memory), keyed by file path.
 * The message is sent right away; the attachment tiles read this to show "uploading".
 */
import { create } from "zustand";
import { gateway } from "../src/lib/gateway";

export type AttachmentUploadStatus = "uploading" | "done" | "failed";

interface AttachmentUploadState {
  byPath: Record<string, AttachmentUploadStatus>;
  set: (filePath: string, status: AttachmentUploadStatus) => void;
}

export const useAttachmentUploadStore = create<AttachmentUploadState>((set) => ({
  byPath: {},
  set: (filePath, status) => set((s) => ({ byPath: { ...s.byPath, [filePath]: status } })),
}));

/** Index a PDF/image into Papr Memory without blocking the send. Tiles show progress. */
export function uploadAttachmentInBackground(p: { filePath: string; chatId: string; fileName: string; mimeType: string }): void {
  const { set } = useAttachmentUploadStore.getState();
  set(p.filePath, "uploading");
  void gateway
    .send("memory:upload-attachment", p, { timeoutMs: 120_000 })
    .then((r) => set(p.filePath, r.success ? "done" : "failed"))
    .catch((e) => {
      console.warn("[attachments] background upload failed:", e);
      set(p.filePath, "failed");
    });
}
