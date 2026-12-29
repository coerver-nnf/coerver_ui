// Spam detection heuristics for public inquiry forms.
// Verdicts:
//  - "drop":  almost certainly a bot (honeypot / instant submit) — pretend success, save nothing
//  - "spam":  looks like spam — save with status "spam", send no email
//  - "ok":    looks legitimate

export type SpamVerdict = "ok" | "spam" | "drop";

export interface SpamCheckInput {
  name: string;
  email: string;
  phone?: string | null;
  message?: string | null;
  /** Honeypot field — humans never see it, bots fill it. */
  website?: string | null;
  /** Milliseconds between first field focus and submit. */
  elapsedMs?: number | null;
}

const URL_PATTERN = /(https?:\/\/|www\.|\[url=|\[link=|<a\s+href)/i;
const MIN_FILL_TIME_MS = 4000;

// Scripts that never appear in legitimate hr/sl/en inquiries.
// Croatian/Slovenian diacritics are Latin, so they are unaffected.
const FOREIGN_SCRIPT = /[\u0400-\u04FF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\u0600-\u06FF]/g;

export function checkSpam(input: SpamCheckInput): { verdict: SpamVerdict; reason: string | null } {
  // 1. Honeypot: the hidden "website" field was filled in.
  if (input.website && input.website.trim() !== "") {
    return { verdict: "drop", reason: "honeypot" };
  }

  // 2. No timing data at all: the request didn't come from our forms
  //    (bots POSTing the API directly). Quarantine it.
  if (typeof input.elapsedMs !== "number" || Number.isNaN(input.elapsedMs)) {
    return { verdict: "spam", reason: "missing_timing" };
  }

  // 3. Submitted faster than any human can fill the form.
  if (input.elapsedMs >= 0 && input.elapsedMs < MIN_FILL_TIME_MS) {
    return { verdict: "spam", reason: "too_fast" };
  }

  const message = input.message || "";
  const name = input.name || "";

  // 4. Links in the name field — real people don't put URLs in their name.
  if (URL_PATTERN.test(name)) {
    return { verdict: "spam", reason: "url_in_name" };
  }

  // 5. Links in the message. Legitimate camp/academy inquiries never
  //    contain URLs; virtually all form spam does.
  if (URL_PATTERN.test(message)) {
    return { verdict: "spam", reason: "url_in_message" };
  }

  // 6. Mostly non-Latin script (Cyrillic, CJK, Arabic) in a hr/sl/en site.
  const combined = `${name} ${message}`;
  const foreign = (combined.match(FOREIGN_SCRIPT) || []).length;
  // Latin letters incl. Croatian/Slovenian diacritics (Latin-1 + Extended A/B)
  const latin = (combined.match(/[A-Za-z\u00C0-\u024F]/g) || []).length;
  const letters = latin + foreign;
  if (letters > 0 && foreign / letters > 0.3) {
    return { verdict: "spam", reason: "foreign_script" };
  }

  // 7. Email and name are suspiciously identical gibberish patterns some
  //    bots use (e.g. name "XRumerTest" style tokens with digits glued on).
  if (/^[A-Za-z]*\d{4,}[A-Za-z]*$/.test(name.trim())) {
    return { verdict: "spam", reason: "bot_name_pattern" };
  }

  return { verdict: "ok", reason: null };
}

/** Max field lengths — anything longer is truncated before saving. */
export const FIELD_LIMITS = {
  name: 120,
  email: 200,
  phone: 40,
  message: 5000,
} as const;

export function clamp(value: string | null | undefined, max: number): string | null {
  if (!value) return null;
  const v = String(value).trim();
  if (!v) return null;
  return v.length > max ? v.slice(0, max) : v;
}
