/**
 * Strip between the share bar and the app: "Preview · Sample data" with a way
 * to Live, or in Live a note that your changes are waiting in Preview.
 * The bar says where you are; this says what that means.
 */
import { previewStrip, type PreviewStripInput } from "../../utils/previewStrip";
import type { PillView } from "../../utils/viewPill";
import "./PreviewStrip.css";

interface Props extends PreviewStripInput {
  onGo: (view: PillView) => void;
}

export function PreviewStrip({ onGo, ...input }: Props) {
  const m = previewStrip(input);
  if (!m) return null;
  return (
    <div className={`pvs pvs--${m.kind}`} role="status">
      <span className="pvs__t">{m.lead ? <b>{m.lead}</b> : null}{m.lead ? " · " : ""}{m.text}</span>
      <button type="button" className="pvs__act" onClick={() => onGo(m.action.to)}>{m.action.label}</button>
    </div>
  );
}
