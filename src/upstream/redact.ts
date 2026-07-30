const SENSITIVE_KEY_PARTS = [
  "secret",
  "apikey",
  "token",
  "password",
  "credential",
  "authorization",
  "cookie"
] as const;

const TOKEN_COUNTER_KEYS = new Set([
  "inputtokens",
  "outputtokens",
  "totaltokens",
  "cachedtokens",
  "reasoningtokens"
]);

const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(\b(?:[A-Z0-9_]*(?:API_?KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL)[A-Z0-9_]*|authorization|cookie)\b\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]]+)/gi,
    "$1[redacted]"
  ],
  [/\b(Bearer)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  [/\b(Basic)[ \t]+[A-Za-z0-9+/=]{8,}/gi, "$1 [redacted]"],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted]"]
];

export function redactCredentialString(
  value: string,
  sensitiveValues: readonly string[] = []
): string {
  let redacted = value;
  for (const secret of [...sensitiveValues].sort((left, right) => right.length - left.length)) {
    if (secret.length < 8) continue;
    redacted = redacted.replaceAll(secret, "[redacted]");
  }
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) {
    redacted = redacted.replace(pattern, replacement);
  }
  return redacted;
}

export function redactCredentialValues(
  value: unknown,
  sensitiveValues: readonly string[] = [],
  depth = 0
): unknown {
  if (typeof value === "string") return redactCredentialString(value, sensitiveValues);
  if (value === null || typeof value !== "object") return value;
  if (depth > 20) return "[redacted]";
  if (Array.isArray(value)) {
    return value.map(item => redactCredentialValues(item, sensitiveValues, depth + 1));
  }
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(record).map(([key, nested]) => [
    key,
    isSensitiveKey(key)
      ? "[redacted]"
      : redactCredentialValues(nested, sensitiveValues, depth + 1)
  ]));
}

export function sensitiveEnvironmentValues(env: NodeJS.ProcessEnv): string[] {
  return [...new Set(Object.entries(env)
    .filter(([key, value]) => value !== undefined && isSensitiveKey(key) && value.length >= 8)
    .map(([, value]) => value as string))];
}

export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (normalized === "env") return true;
  if (TOKEN_COUNTER_KEYS.has(normalized)) return false;
  return SENSITIVE_KEY_PARTS.some(part => normalized.includes(part));
}
