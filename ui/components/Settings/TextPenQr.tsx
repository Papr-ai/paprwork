/**
 * QR code that starts a text to Pen from the user's phone (Connectors › Texting).
 * Pen's line can only reply, so the user texts first; most people are on a desktop, so the phone
 * camera is the reliable path. SMSTO: is read by the iOS and Android cameras and opens Messages
 * with the number and the first text filled in.
 */
import qrcode from "qrcode-generator";

export const HELLO = "Hi Pen";

/** What the QR holds: number + first text. */
export function textPenQrData(line: string): string {
  return `SMSTO:${line}:${HELLO}`;
}

/** sms: link for "Open Messages on this computer" (Mac Messages / Phone Link on Windows). */
export function textPenUrl(line: string): string {
  return `sms:${line}&body=${encodeURIComponent(HELLO)}`;
}

/** SVG path of the dark modules, one unit per module, with a 2-module quiet zone. */
export function qrPath(data: string): { size: number; d: string } {
  const qr = qrcode(0, "M");
  qr.addData(data);
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 2} ${r + 2}h1v1h-1z`;
  return { size: n + 4, d };
}

export function TextPenQr({ line }: { line: string }) {
  const { size, d } = qrPath(textPenQrData(line));
  return (
    <svg className="texting-row__qr" viewBox={`0 0 ${size} ${size}`} role="img"
      aria-label={`QR code: text ${HELLO} to ${line}`} shapeRendering="crispEdges">
      <rect width={size} height={size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}
