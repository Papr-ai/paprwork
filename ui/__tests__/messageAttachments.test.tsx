import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MessageAttachments } from "../components/Chat/MessageAttachments";
import { useAttachmentUploadStore } from "../stores/attachmentUploadStore";

vi.mock("../src/lib/gateway", () => ({ gateway: { send: vi.fn() } }));
vi.mock("../utils/messageAttachments", async (orig) => ({
  ...(await orig<typeof import("../utils/messageAttachments")>()),
  loadAttachmentPreviewSrc: () => Promise.resolve(null),
}));

const img = (id: string) => ({ id, name: `${id}.png`, kind: "file", mimeType: "image/png", filePath: `/tmp/${id}.png` });

describe("MessageAttachments", () => {
  it("shows images as compact tiles in one row and files as chips", () => {
    const { container } = render(
      <MessageAttachments attachments={[img("a"), img("b"), { id: "c", name: "notes.pdf", kind: "file", mimeType: "application/pdf", filePath: "/tmp/c.pdf" }]} />,
    );
    expect(container.querySelectorAll(".message-attachment--image")).toHaveLength(2);
    expect(screen.getByText("notes.pdf")).toBeTruthy();
  });

  it("shows an uploading veil while the background upload runs", () => {
    useAttachmentUploadStore.getState().set("/tmp/a.png", "uploading");
    render(<MessageAttachments attachments={[img("a")]} />);
    expect(screen.getByRole("status", { name: "Uploading" })).toBeTruthy();
  });
});
