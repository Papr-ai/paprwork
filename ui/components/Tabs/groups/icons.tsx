/** Tab groups glyphs: 16px grid, 1.5 stroke, currentColor (SF Symbols weight). */
import React from "react";

const S = ({ d, size = 14 }: { d: React.ReactNode; size?: number }) => (
  <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d}</svg>
);

export const StackIcon = () => <S d={<><rect x="2.5" y="5.5" width="11" height="8" rx="2" /><path d="M4.5 3.5h7" /></>} />;
export const CloseIcon = () => <S size={11} d={<path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />} />;
export const ChevIcon = () => <S size={12} d={<path d="M5 6.5l3 3 3-3" />} />;
export const PlusIcon = () => <S d={<path d="M8 3.5v9M3.5 8h9" />} />;
export const SparkIcon = () => <S d={<path d="M8 2.5l1.3 3.6 3.7 1.4-3.7 1.4L8 12.5 6.7 8.9 3 7.5l3.7-1.4z" />} />;
export const TargetIcon = () => <S size={11} d={<><circle cx="8" cy="8" r="5.5" /><circle cx="8" cy="8" r="2.2" /></>} />;
export const ChatIcon = () => <S size={12} d={<path d="M3 4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5v5a1.5 1.5 0 0 1-1.5 1.5H7l-3 2.5V11A1.5 1.5 0 0 1 3 9.5z" />} />;
export const AppIcon = () => <S size={12} d={<><rect x="3" y="3" width="4" height="4" rx="1" /><rect x="9" y="3" width="4" height="4" rx="1" /><rect x="3" y="9" width="4" height="4" rx="1" /><rect x="9" y="9" width="4" height="4" rx="1" /></>} />;
export const DocIcon = () => <S size={12} d={<><path d="M4.5 2.5h5l3 3v8h-8z" /><path d="M9.5 2.5v3h3M6.5 9h4M6.5 11.5h3" /></>} />;

export const kindIcon = (type: string) => (type === "chat" ? <ChatIcon /> : type === "document" || type === "documents" ? <DocIcon /> : <AppIcon />);

export const Dot = ({ color, big }: { color: string; big?: boolean }) => (
  <i className={`tg-dot${big ? " tg-dot--big" : ""}`} style={{ "--c": color } as React.CSSProperties} />
);
