/**
 * Read-only attachment chips shown on sent user messages.
 */

import React, { useEffect, useState } from "react";
import type { MessageAttachment } from "../../types/chat";
import {
  attachmentKindLabel,
  isImageAttachment,
  loadAttachmentPreviewSrc,
} from "../../utils/messageAttachments";
import { useAttachmentUploadStore } from "../../stores/attachmentUploadStore";
import "./MessageAttachments.css";

interface MessageAttachmentsProps {
  attachments: MessageAttachment[];
}

function AttachmentIcon({ attachment }: { attachment: MessageAttachment }) {
  if (attachment.mimeType === "application/pdf") {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
        <path
          d="M7 3h7l5 5v13a1 1 0 01-1 1H7a1 1 0 01-1-1V4a1 1 0 011-1z"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
        <path d="M14 3v5h5" stroke="currentColor" strokeWidth="1.5" />
        <path
          d="M8.5 13h7M8.5 16.5h5"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (isImageAttachment(attachment)) {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
        <rect
          x="3"
          y="5"
          width="18"
          height="14"
          rx="2"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <circle cx="9" cy="10" r="1.5" fill="currentColor" />
        <path
          d="M3 16l4.5-4 3 3L14 11l7 7"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path d="M14 2v6h6M9 15h6M9 11h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function AttachmentImageThumb({ attachment }: { attachment: MessageAttachment }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!attachment.filePath) return;

    let cancelled = false;
    setSrc(null);
    setFailed(false);

    void loadAttachmentPreviewSrc(attachment.filePath, attachment.mimeType)
      .then((previewSrc) => {
        if (cancelled) return;
        if (previewSrc) {
          setSrc(previewSrc);
        } else {
          setFailed(true);
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });

    return () => {
      cancelled = true;
    };
  }, [attachment.filePath, attachment.mimeType]);

  if (failed || !src) {
    return (
      <span className="message-attachment__icon">
        <AttachmentIcon attachment={attachment} />
      </span>
    );
  }

  return (
    <img
      className="message-attachment__thumb"
      src={src}
      alt={attachment.name}
      onError={() => setFailed(true)}
    />
  );
}

function UploadBadge({ filePath }: { filePath?: string }) {
  const status = useAttachmentUploadStore((s) => (filePath ? s.byPath[filePath] : undefined));
  if (status !== "uploading") return null;
  return <span className="message-attachment__busy" role="status" aria-label="Uploading"><i /></span>;
}

export function MessageAttachments({ attachments }: MessageAttachmentsProps) {
  if (attachments.length === 0) return null;
  const images = attachments.filter((a) => isImageAttachment(a) && a.filePath);
  const files = attachments.filter((a) => !images.includes(a));

  return (
    <div className="message-attachments" data-testid="message-attachments">
      {images.map((a) => (
        <div key={a.id} className="message-attachment message-attachment--image" title={a.name}>
          <AttachmentImageThumb attachment={a} />
          <UploadBadge filePath={a.filePath} />
        </div>
      ))}
      {files.map((a) => (
        <div key={a.id} className="message-attachment" title={a.name}>
          <span className="message-attachment__icon">
            <AttachmentIcon attachment={a} />
          </span>
          <span className="message-attachment__name">{a.name}</span>
          <span className="message-attachment__kind">{attachmentKindLabel(a)}</span>
          <UploadBadge filePath={a.filePath} />
        </div>
      ))}
    </div>
  );
}
