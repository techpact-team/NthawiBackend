# Nthawi Copilot — disabled-by-default pilot

Enable only in a controlled pilot using fictional employee data until provider privacy terms, retention and notices are reviewed. No provider API keys in the browser or repository. Set server-only variables:

```env
AI_ENABLED=true
AI_PILOT_USER_IDS=<comma-separated existing Nthawi user UUIDs, or *>
GROQ_API_KEY=<secret from Groq console>
```

Use the protected server environment file, not workflow logs. This first implementation uses Groq GPT-OSS 20B only, with an isolated provider class; no automatic paid fallback. It reserves shared database-backed request/token allowances before each request (8/min, 90/day, 6000 estimated tokens/min, 160000/day, 20 requests/user/day). Reservations use a padded estimate of static instructions/schema plus the full variable UTF-8 input and completion allowance. Successful Groq usage receipts reconcile reservations to total_tokens without touching later windows. Missing/failed receipts retain the reservation and request counts are never refunded. Groq remains the authority for actual upstream token limits, which may differ by account; other consumers of the key are outside local accounting. The existing counters and hard request ceilings are retained. Safe rate-limit messages and structured copilot.rate_limited events distinguish local minute/day/user-day limits, oversized requests and upstream throttling. No user content or provider response bodies are logged. Keep the account on the free plan. No automatic retry.

Capabilities: help and clarification; workspace creation (optionally up to 5 employees); bulk employee registration with invitation queueing; resend invitation; uniform schedules; manual-confirmed workplaces; scoped employee search; scoped attendance shift totals. Workplace geofence and assignment rules remain in normal services. The preview is server-generated, encrypted and bound to the authenticated session, expires after 5 minutes and requires a distinct confirmation. A database one-use marker commits atomically with domain changes. Email delivery is queued, not reported as delivered. An ambiguous confirmation response requires checking the normal application; do not repeat the action automatically.

This initial pilot uses short browser-held conversation context, no durable chat history, no provider-side remote tools, no attendance mutations, no assignment tool, no role escalation and no report export. Read-only query results and credentials are not sent back to Groq. Ordinary chat input can contain personal information; restrict pilot to synthetic data. Further actions and durable conversation storage require separate privacy and security review.

Endpoints: GET /api/v1/copilot/status, POST /api/v1/copilot/message, POST /api/v1/copilot/confirm, POST /api/v1/copilot/cancel. Existing cookie authentication and write-origin/header rules apply. Normal application operation is unchanged when disabled. To disable, set AI_ENABLED=false and restart the API using approved deployment procedure.

## Open authenticated pilot

Set `AI_PILOT_USER_IDS=*` to explicitly allow all signed-in ordinary Nthawi users, including new accounts, without individual UUID enrollment. The wildcard must be the entire value, not combined with UUIDs. Anonymous requests and platform-administrator sessions remain excluded. The same workspace membership checks, role restrictions, one-time confirmation tokens, and shared provider budgets apply. This is a temporary access mode, not unlimited AI usage. Before broad rollout of real workforce data, review Groq data handling and inform users; keep testing synthetic-only in the interim. To return to a restricted pilot, restore a comma-separated UUID list and recreate the API; `AI_ENABLED=false` is the emergency off switch. Existing installations already pass AI_PILOT_USER_IDS through Compose and require no new environment key. Never use the wildcard on an earlier backend that does not support it; startup validation will reject it.
