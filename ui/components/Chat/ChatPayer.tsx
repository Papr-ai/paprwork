/**
 * Who pays for a chat turn, shown in the composer:
 *   - model pill: a small Claude/ChatGPT mark when it runs on your subscription
 *   - next to the context circle: "Subscription" or "Papr credits", in words, no hover needed
 * Your own API key or a local model shows nothing (you already know you set that up).
 *
 * The mark is one color (currentColor via CSS mask), so it follows dark/light mode and stays quiet.
 */
import * as React from "react";
import openaiSvg from "../../assets/brand/openai-logomark.svg?raw";
import anthropicSvg from "../../assets/brand/anthropic-logomark.svg?raw";
import "./ChatPayer.css";

export type ChatPayer = "anthropic" | "openai" | "credits" | null;

const uri = (svg: string) => `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}")`;
const MARKS = { anthropic: uri(anthropicSvg), openai: uri(openaiSvg) } as const;
const NAMES = { anthropic: "Claude", openai: "ChatGPT" } as const;

export function payerLabel(p: Exclude<ChatPayer, null>): string {
  return p === "credits" ? "Papr credits" : "Subscription";
}

export function payerTitle(p: Exclude<ChatPayer, null>): string {
  return p === "credits" ? "Runs on Papr credits" : `Runs on your ${NAMES[p]} subscription`;
}

export function PayerMark({ brand }: { brand: "anthropic" | "openai" }): React.ReactElement {
  const mask = MARKS[brand];
  return (
    <span
      className="chat-payer-mark"
      role="img"
      aria-label={payerTitle(brand)}
      title={payerTitle(brand)}
      style={{ WebkitMaskImage: mask, maskImage: mask }}
    />
  );
}
