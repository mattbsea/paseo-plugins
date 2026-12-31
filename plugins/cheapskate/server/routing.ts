export type QuotaReset = { resetAt: number; label: string };

export function startingBackend(
  chain: string[], active: string | undefined, limits: Record<string, QuotaReset>,
  autoReturn: boolean, tryPrimary: boolean, now: number,
) {
  const activeIndex = active === undefined ? -1 : chain.indexOf(active);
  if (tryPrimary || activeIndex < 0) return chain[0];
  const recovered = autoReturn && chain.slice(0, activeIndex).find((backend) => limits[backend]?.resetAt <= now);
  return recovered || chain[activeIndex];
}

const zonedTimestamp = String.raw`\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)`;
const resetTimestamp = new RegExp(String.raw`\bresets?\s+at\s+(${zonedTimestamp})\b`, "i");
/** Milliseconds from a compact `3h2m9s` duration. Any subset of hours, minutes, and seconds. */
export function relativeDurationMs(duration: string): number | undefined {
  const match = /^(\d+h)?(\d+m)?(\d+s)?$/i.exec(duration);
  if (!match || duration === "") return undefined;
  const hours = Number(match[1]?.slice(0, -1) ?? 0);
  const minutes = Number(match[2]?.slice(0, -1) ?? 0);
  const seconds = Number(match[3]?.slice(0, -1) ?? 0);
  if (!match[1] && !match[2] && !match[3]) return undefined;
  const ms = ((hours * 60 + minutes) * 60 + seconds) * 1000;
  return ms > 0 ? ms : undefined;
}

const antigravityQuotaCore = "Individual quota reached. Please upgrade your subscription to increase your limits.";
const antigravityResetLead = " Resets in ";

function antigravityBody(text: string): string {
  let body = text.trim();
  if (body.startsWith("⚠")) {
    body = body.slice(1);
    if (body.startsWith("\uFE0F")) body = body.slice(1);
    body = body.trimStart();
  }
  return body;
}

/** The whole assistant message is Antigravity's quota notice, not a longer answer that mentions quota. */
export function isAntigravityQuotaNotice(text: string): boolean {
  const body = antigravityBody(text);
  if (body === antigravityQuotaCore) return true;
  if (!body.startsWith(antigravityQuotaCore)) return false;
  const rest = body.slice(antigravityQuotaCore.length);
  if (!rest.startsWith(antigravityResetLead)) return false;
  const duration = rest.slice(antigravityResetLead.length);
  return duration.endsWith(".") && relativeDurationMs(duration.slice(0, -1)) !== undefined;
}

/** True while streamed text can still grow into {@link isAntigravityQuotaNotice}. */
export function isAntigravityQuotaPrefix(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed === "⚠" || trimmed === "⚠\uFE0F") return true;
  const body = antigravityBody(text);
  if (antigravityQuotaCore.startsWith(body)) return true;
  if (!body.startsWith(antigravityQuotaCore)) return false;
  const rest = body.slice(antigravityQuotaCore.length);
  if (antigravityResetLead.startsWith(rest)) return true;
  if (!rest.startsWith(antigravityResetLead)) return false;
  const duration = rest.slice(antigravityResetLead.length);
  if (duration.endsWith(".")) return relativeDurationMs(duration.slice(0, -1)) !== undefined;
  return isRelativeDurationPrefix(duration);
}

function isRelativeDurationPrefix(value: string): boolean {
  if (value === "") return true;
  let index = 0;
  const units = ["h", "m", "s"];
  let unitIndex = 0;
  let sawUnit = false;
  while (index < value.length) {
    if (value[index] === ".") return sawUnit && index === value.length - 1;
    if (!/\d/.test(value[index] ?? "")) return false;
    while (index < value.length && /\d/.test(value[index] ?? "")) index += 1;
    if (index === value.length) return true;
    const unit = value[index]?.toLowerCase();
    const found = units.slice(unitIndex).indexOf(unit ?? "");
    if (found < 0) return false;
    unitIndex += found + 1;
    sawUnit = true;
    index += 1;
  }
  return true;
}

export function providerResetAt(error: { message: string; diagnostic?: string }, now: number) {
  const text = [error.message, error.diagnostic].filter(Boolean).join("\n");
  const milliseconds = text.match(/\bretry-after-ms\s*:\s*(\d+)(?![.\d])/i)?.[1];
  const seconds = text.match(/\bretry-after\s*:\s*(\d+)(?![.\d])/i)?.[1];
  const headerDate = text.match(/\bretry-after\s*:\s*([A-Z]{3}, \d\d [A-Z]{3} \d{4} \d\d:\d\d:\d\d GMT)\b/i)?.[1];
  const resetAt = resetTimestamp.exec(text)?.[1] ?? headerDate;
  const relative = text.match(/\bresets\s+in\s+((?:\d+h)?(?:\d+m)?(?:\d+s)?)(?=$|[^a-z0-9])/i)?.[1];
  const relativeMs = relative ? relativeDurationMs(relative) : undefined;
  const value = milliseconds !== undefined ? now + Number(milliseconds)
    : seconds !== undefined ? now + Number(seconds) * 1000
    : resetAt ? Date.parse(resetAt)
    : relativeMs !== undefined ? now + relativeMs
    : NaN;
  return Number.isFinite(value) && value > now && value <= 8.64e15 ? value : undefined;
}

export type FailureClass = "limit" | "failed" | "terminal";

export function classifyFailure(
  error: { message: string; code?: string; diagnostic?: string }, overload: boolean, eligible: boolean,
): FailureClass {
  const code = error.code?.toLowerCase().replaceAll("-", "_");
  if (code === "canceled" || code === "cheapskate_backend_disconnect"
    || ["invalid_request", "invalid_argument", "request_invalid", "bad_request", "permission_mismatch",
      "permission_denied", "identity_mismatch", "provider_identity_mismatch"].includes(code ?? "")) return "terminal";
  if (!eligible) return "terminal";
  if (code && ["529", "overloaded", "overloaded_error", "provider_overloaded"].includes(code)) {
    return overload ? "failed" : "terminal";
  }
  if (code && ["429", "rate_limit", "rate_limited", "rate_limit_exceeded", "usage_limit_reached",
    "usage_limit_exceeded", "quota_exceeded", "insufficient_quota", "resource_exhausted"].includes(code)) {
    return "limit";
  }
  const message = error.message.trim();
  if (/^invalid[ _-]request(?:_error)?\b/i.test(message)) return "terminal";
  const rateLimit = /^rate[ _-]limit[.!]?$/i.test(message)
    || /\b(?:rate[ _-]limit(?:ed| exceeded| reached| hit)|too many requests)\b/i.test(message)
    || /\b429 error\b/i.test(message)
    || /"status"\s*:\s*429\b/.test(error.diagnostic ?? "");
  const quota = /\b(?:insufficient[_ ]quota|(?:usage limit|quota) (?:exceeded|exhausted|reached))\b/i.test(message)
    || /\b(?:(?:exceeded|exhausted|reached) (?:your |the )?(?:usage limit|quota)|hit your (?:usage )?limit)\b/i.test(message);
  if (rateLimit || quota) return "limit";
  const details = `${message}\n${error.diagnostic ?? ""}`;
  if (/\b(?:overloaded(?:_error)?|provider overload)\b/i.test(details)) return overload ? "failed" : "terminal";
  return "failed";
}
