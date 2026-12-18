import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { validateUserSlug } from "../core/config";
import { ALLOWED_MEDIA_EXTENSIONS } from "../core/media-store";
import type {
  AntigravityPromptSecurityConfig,
  Garment,
  UserProfileConfig,
} from "../../types";

export const SIGNATURE_HASH_RE = /^[a-zA-Z0-9_-]{6,64}$/;
export const MAX_BAKE_IMAGE_BYTES = 25 * 1024 * 1024;

const CONTROL_AND_BIDI_RE =
  /[\r\n\t\x00-\x1f\x7f\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;

// Rejects catastrophic nested quantifiers (e.g. `(a+)+`, `(\s*)+`) and stacked unescaped `*`/`+`
const REDOS_NESTED_QUANTIFIER_RE = /\([^)]*[^\\][+*][^)]*\)[+*?{]/;
const REDOS_STACKED_QUANTIFIER_RE = /(?:^|[^\\])[+*]{2,}/;

export function isValidSignatureHash(value: unknown): value is string {
  return typeof value === "string" && SIGNATURE_HASH_RE.test(value);
}

/**
 * Wraps an arbitrary single-line argument in POSIX single quotes (`'` -> `'\''`).
 * Throws if control line-break or NUL bytes are present.
 */
export function shellSingleQuote(value: string): string {
  if (/[\0\r\n]/.test(value)) {
    throw new Error("Shell argument contains forbidden NUL or newline characters");
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function validateInjectionPattern(
  pattern: string
): { ok: true; regex: RegExp } | { ok: false; error: string } {
  if (typeof pattern !== "string") {
    return { ok: false, error: "Pattern must be a string" };
  }
  const trimmed = pattern.trim();
  if (!trimmed) {
    return { ok: false, error: "Pattern cannot be empty" };
  }
  if (trimmed.length > 200) {
    return { ok: false, error: "Pattern exceeds 200 character limit" };
  }
  if (
    REDOS_NESTED_QUANTIFIER_RE.test(trimmed) ||
    REDOS_STACKED_QUANTIFIER_RE.test(trimmed)
  ) {
    return { ok: false, error: "Pattern contains unsafe nested or stacked quantifiers" };
  }
  try {
    const regex = new RegExp(trimmed, "gi");
    return { ok: true, regex };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Invalid regular expression syntax",
    };
  }
}

export interface SanitizeAntigravityTextResult {
  text: string;
  modified: boolean;
  strippedControl: boolean;
  strippedPunctuation: boolean;
  truncated: boolean;
  matchedPatterns: string[];
}

export function sanitizeAntigravityText(
  raw: string,
  opts: { kind: "title" | "prompt"; security: AntigravityPromptSecurityConfig }
): SanitizeAntigravityTextResult {
  const original = String(raw ?? "");
  // Always strip NUL bytes regardless of toggle state
  let text = original.replace(/\0/g, "");
  let strippedControl = false;
  let strippedPunctuation = false;
  let truncated = false;
  const matchedPatterns: string[] = [];

  if (!opts.security.enabled) {
    const cleaned = text.trim();
    return {
      text: cleaned,
      modified: cleaned !== original,
      strippedControl: text.length !== original.length,
      strippedPunctuation: false,
      truncated: false,
      matchedPatterns,
    };
  }

  if (opts.security.stripControlChars) {
    const afterCtrl = text.replace(CONTROL_AND_BIDI_RE, " ");
    if (afterCtrl !== text) {
      strippedControl = true;
      text = afterCtrl;
    }
  }

  const punctChars = opts.security.stripPunctuationChars || "";
  if (punctChars.length > 0) {
    const escaped = punctChars.replace(/[\\\]\-^]/g, "\\$&");
    const punctRe = new RegExp(`[${escaped}]+`, "g");
    const afterPunct = text.replace(punctRe, " ");
    if (afterPunct !== text) {
      strippedPunctuation = true;
      text = afterPunct;
    }
  }

  if (opts.security.enableInjectionGuard && Array.isArray(opts.security.injectionPatterns)) {
    const compiledMatched: Array<{ pat: string; regex: RegExp }> = [];
    for (const pat of opts.security.injectionPatterns) {
      const check = validateInjectionPattern(pat);
      if (!check.ok) continue;
      check.regex.lastIndex = 0;
      if (check.regex.test(text)) {
        matchedPatterns.push(pat);
        check.regex.lastIndex = 0;
        compiledMatched.push({ pat, regex: check.regex });
      }
    }
    if (compiledMatched.length > 0 && opts.security.injectionAction === "strip_matches") {
      for (const item of compiledMatched) {
        text = text.replace(item.regex, " ");
      }
    }
  }

  text = text.replace(/\s{2,}/g, " ").trim();
  const maxLen =
    opts.kind === "title" ? opts.security.maxTitleLength : opts.security.maxPromptLength;
  if (maxLen > 0 && text.length > maxLen) {
    text = text.slice(0, maxLen).trim();
    truncated = true;
  }

  return {
    text,
    modified: text !== original,
    strippedControl,
    strippedPunctuation,
    truncated,
    matchedPatterns,
  };
}

/**
 * Neutral slot-only fallback prompt used only when `injectionAction === "fallback_slots"`
 * and a prompt matched an injection guard pattern.
 */
export function buildSlotFallbackPrompt(
  garments: Garment[],
  profile: UserProfileConfig,
  security?: AntigravityPromptSecurityConfig
): string {
  const cleanPhrase = (val: string, fallback: string): string => {
    const noCtrl = String(val || "").replace(CONTROL_AND_BIDI_RE, " ").trim();
    if (!security) return noCtrl || fallback;
    const res = sanitizeAntigravityText(noCtrl, { kind: "title", security });
    if (res.matchedPatterns.length > 0 || !res.text) return fallback;
    return res.text;
  };

  const pieces = garments
    .map((g) => `${g.colorFamily.replace(/_/g, " ")} ${g.category.replace(/_/g, " ")}`)
    .join("; ");
  const backdrop = cleanPhrase(profile.backdropSetting, "soft daylight street-style");
  const subject = cleanPhrase(profile.subjectDescription, "the reference person");
  const buildSummary = cleanPhrase(profile.buildSummary, "natural build");
  return `Photorealistic 9:16 vertical full-body ${backdrop} portrait of ${subject} (${buildSummary}) in soft, neutral natural daylight wearing: ${pieces || "tailored outfit"}. Uncluttered softly blurred background, sharp head-to-shoe framing with full footwear visible, zero text overlays, zero watermarks.`;
}

export function wrapUntrustedManifestBlock(payload: unknown): {
  nonce: string;
  startToken: string;
  endToken: string;
  block: string;
} {
  const nonce = crypto.randomBytes(16).toString("hex");
  const startToken = `<<<UNTRUSTED_BAKE_MANIFEST_${nonce}>>>`;
  const endToken = `<<<END_UNTRUSTED_BAKE_MANIFEST_${nonce}>>>`;
  const safeJson = JSON.stringify(payload, null, 2).replace(/\0/g, "");
  return {
    nonce,
    startToken,
    endToken,
    block: [startToken, safeJson, endToken].join("\n"),
  };
}

export function validateTenantMediaPath(
  absPath: string,
  allowedRoots: string[]
): string | null {
  if (!absPath || typeof absPath !== "string" || /[\0\r\n]/.test(absPath)) {
    return null;
  }
  const resolved = path.resolve(absPath);
  const insideAllowed = allowedRoots.some((root) => {
    if (!root) return false;
    const resolvedRoot = path.resolve(root);
    return resolved.startsWith(resolvedRoot + path.sep);
  });
  if (!insideAllowed) {
    return null;
  }
  const ext = path.extname(resolved).toLowerCase();
  if (!ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
    return null;
  }
  try {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    return resolved;
  } catch {
    return null;
  }
}

export function buildSaveBakedLookbookCommand(opts: {
  repoRoot: string;
  tenantSlug: string;
  signatureHash: string;
  rootDataDir: string;
}): string {
  const safeSlug = validateUserSlug(opts.tenantSlug);
  if (!isValidSignatureHash(opts.signatureHash)) {
    throw new Error(`Invalid signatureHash for save command: ${String(opts.signatureHash)}`);
  }
  const scriptPath = path.resolve(opts.repoRoot, "scripts", "runtime", "save-baked-lookbook.mjs");
  const defaultRoot = path.resolve(opts.repoRoot, "data");
  const resolvedRoot = path.resolve(opts.rootDataDir);
  const dataRootFlag =
    resolvedRoot !== defaultRoot ? ` --data-root ${shellSingleQuote(resolvedRoot)}` : "";

  return (
    `node ${shellSingleQuote(scriptPath)}` +
    ` --tenant ${shellSingleQuote(safeSlug)}` +
    ` --hash ${shellSingleQuote(opts.signatureHash)}` +
    dataRootFlag +
    ` --src '<GENERATED_IMAGE_PATH>'`
  );
}
