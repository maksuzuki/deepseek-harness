---
kind: upgrade-guide
description: "pi-ai invalid completed tool arguments now use MALFORMED_TOOL_ARGUMENTS instead of MALFORMED_RESPONSE."
---

# `MALFORMED_TOOL_ARGUMENTS` identifies invalid pi-ai tool arguments

English | [中文](guide.zh.md)

## Change

At this release, pi-ai reported invalid completed tool-call arguments as `MALFORMED_TOOL_ARGUMENTS` instead of the broader `MALFORMED_RESPONSE`. Consumers that routed this failure or configured it in `retryPolicy.retryableCodes` were affected. Other malformed provider responses continued to use `MALFORMED_RESPONSE`.

## Migration

1. Replace `MALFORMED_RESPONSE` with `MALFORMED_TOOL_ARGUMENTS` in handling that targets invalid completed tool arguments.
2. To retry this failure once without reducing the shared retry limit, add `MALFORMED_TOOL_ARGUMENTS` to the provider's `retryPolicy.retryableCodes` and set `retryPolicy.maxRetriesByCode.MALFORMED_TOOL_ARGUMENTS` to `1`.
3. Confirm that an invalid tool-call attempt records `MALFORMED_TOOL_ARGUMENTS`, dispatches no call from that response, and records at most one `llm/retry` in the same step.

Current pi-ai emits `INVALID_TOOL_ARGUMENTS`. Existing `MALFORMED_TOOL_ARGUMENTS` values in `retryableCodes` and `maxRetriesByCode` resolve to that code, so the per-code retry limit above still applies. New settings should use `INVALID_TOOL_ARGUMENTS`; listing both names in one field is rejected as a duplicate. See the [later code change](../../v0.2.3-alpha.2/invalid-tool-arguments-code/guide.md).
