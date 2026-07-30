# Reasoning Visibility Design

## Goal

Expose upstream thinking/reasoning content for internal debugging while preserving
credential redaction.

## Scope

- Preserve Cline `reasoning_delta` and `reasoning_end` content.
- Preserve OMP and Pi thinking delta/end content.
- Preserve thinking extracted from `<think>...</think>` blocks.
- Continue masking API keys, bearer/basic credentials, GitHub tokens, AWS keys,
  JWTs, configured secret values, and sensitive structured fields.
- Keep legacy events whose only value is `[redacted]` hidden in Live Output.
- Apply only to newly processed events; existing JSONL data is not rewritten.

## Data Flow

The shared upstream summarizer will stop replacing reasoning signals wholesale.
Instead, it will extract the relevant delta, accumulated, content, or thinking
value and pass each string through the existing credential-string sanitizer.
Normalized adapter events will therefore carry debuggable reasoning text into
the event store and Live Output reducer.

The Dashboard already accumulates thinking deltas and reconciles them against
the authoritative end content. That behavior remains unchanged. Its legacy
`[redacted]` suppression remains as a compatibility safeguard.

## Safety Boundary

Reasoning visibility does not disable general secret protection. Credential-like
substrings and configured environment secret values remain replaced with
`[redacted]`. Structured keys classified as sensitive remain redacted.

## Verification

- Cline reasoning delta and final content survive normalization.
- OMP and Pi thinking delta/end content survive summarization.
- Thinking extracted from think blocks survives summarization.
- Credentials embedded in reasoning remain redacted.
- Dashboard projection reconstructs and displays the resulting thinking stream.
- Full tests, typecheck, and dashboard production build pass.
