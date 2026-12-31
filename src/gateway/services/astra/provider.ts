import { setTimeout as delay } from "node:timers/promises";
import { MODEL } from "./contracts.js";
const URL = "https://api.openai.com/v1/responses";
export async function platformKey() {
  const { getApiKeys } = await import("../../utils/keyResolver.js");
  const key = (await getApiKeys(["OPENAI_API_KEY"])).OPENAI_API_KEY?.trim();
  if (!key || !/^sk-(?!org-|ant-|oat|ort)[a-zA-Z0-9_-]{12,}$/.test(key))
    throw new Error("need-platform-key");
  return key;
}
// No transport retries or redirects. Never include a provider body, request or token in errors.
async function exchange(
  key: string,
  signal: AbortSignal,
  path: string,
  data?: string,
) {
  const reply = await fetch(URL + path, {
    method: data ? "POST" : "GET",
    redirect: "error",
    signal,
    headers: {
      Authorization: "Bearer " + key,
      "Content-Type": "application/json",
    },
    body: data,
  });
  if (!reply.ok || !reply.body) {
    await reply.body?.cancel();
    throw new Error("provider");
  }
  const reader = reply.body.getReader(),
    chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 2000000) {
      await reader.cancel();
      throw new Error("oversize response");
    }
    chunks.push(Buffer.from(value));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
export async function respond(
  key: string,
  signal: AbortSignal,
  body: Record<string, unknown>,
) {
  const data = JSON.stringify(body);
  if (Buffer.byteLength(data) > 20 * 1024 * 1024)
    throw new Error("payload limit");
  let result = await exchange(key, signal, "", data);
  if (body.background) {
    const id = result?.id;
    if (typeof id !== "string" || !/^resp_[a-zA-Z0-9_-]{1,160}$/.test(id))
      throw new Error("response id");
    try {
      // This is the provider's async response, not Papr job polling. Only GET the same id.
      while (["queued", "in_progress"].includes(result.status)) {
        await delay(3000, undefined, { signal });
        result = await exchange(key, signal, "/" + id);
        if (result.id !== id) throw new Error("unexpected id");
      }
    } catch (err) {
      await exchange(
        key,
        AbortSignal.timeout(5000),
        "/" + id + "/cancel",
        "{}",
      ).catch(() => {});
      throw err;
    }
  }
  if (
    !new RegExp("^gpt-6\\.3-astra(?:-\\d{4}-\\d{2}-\\d{2})?$").test(
      result?.model,
    ) ||
    result.status !== "completed" ||
    result.error ||
    !Array.isArray(result.output)
  )
    throw new Error("incomplete Astra response");
  return result;
}
export function measure(u: any) {
  const inputTokens = u?.input_tokens,
    outputTokens = u?.output_tokens,
    cacheReadTokens = u?.input_tokens_details?.cached_tokens ?? 0,
    cacheWriteTokens = u?.input_tokens_details?.cache_write_tokens ?? 0;
  const extended =
    u?.input_tokens_details?.cache_write_tokens_details?.ttl_12h_tokens ?? 0;
  if (
    extended > cacheWriteTokens ||
    ![
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      extended,
    ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    cacheReadTokens + cacheWriteTokens > inputTokens
  )
    throw new Error("invalid usage");
  const long = inputTokens > 272000;
  const costUsd =
    ((inputTokens - cacheReadTokens - cacheWriteTokens) * (long ? 16 : 8) +
      outputTokens * (long ? 60 : 40) +
      cacheReadTokens * (long ? 0.8 : 0.4) +
      (cacheWriteTokens + extended) * (long ? 20 : 10)) /
    1e6;
  return {
    model: MODEL,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite12hTokens: extended,
    costUsd,
  };
}
