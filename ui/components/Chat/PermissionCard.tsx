/**
 * PermissionCard — "Allow Pen to use KEY?" when a tool needs an ask-each-use key.
 * Drawn like the Focus / mention cards and docked on the composer (ComposerDock), so the
 * question is always next to where the user types. Claiming the request suppresses the modal.
 */

import React, { useState, useEffect } from "react";
import { usePermissionStore } from "../../stores/permissionStore";
import "./MentionCard.css";
import "./PermissionCard.css";

export const PermissionCard: React.FC = () => {
  const { activeRequest, respond, claimForChat } = usePermissionStore();
  const [alwaysAllow, setAlwaysAllow] = useState(false);

  // Claim the request for inline rendering (suppresses the modal fallback)
  useEffect(() => {
    if (activeRequest) claimForChat();
  }, [activeRequest, claimForChat]);

  // Reset checkbox when request changes
  useEffect(() => {
    setAlwaysAllow(false);
  }, [activeRequest?.requestId]);

  if (!activeRequest) return null;

  const toolName = activeRequest.toolContext?.toolName;
  const command = activeRequest.toolContext?.command;

  return (
    <section className="mention-card permission-card" aria-label={`Allow ${activeRequest.keyName}?`}>
      <header>
        <small>Allow key use?</small>
        {toolName ? <em className="mention-chip">{toolName}</em> : null}
      </header>
      <h3>
        Use <code className="permission-card__key">{activeRequest.keyName}</code>
      </h3>
      {activeRequest.description ? <p className="mention-card__text">{activeRequest.description}</p> : null}
      {command ? <code className="permission-card__cmd">{command}</code> : null}

      <label className="permission-card__always">
        <input type="checkbox" checked={alwaysAllow} onChange={(e) => setAlwaysAllow(e.target.checked)} />
        Always allow, don't ask again
      </label>

      <div className="mention-acts">
        <button type="button" className="mention-primary" onClick={() => respond({ approved: true, alwaysAllow: alwaysAllow || undefined })}>
          Allow
        </button>
        <button type="button" className="mention-ghost" onClick={() => respond({ approved: false })}>
          Deny
        </button>
      </div>
    </section>
  );
};
