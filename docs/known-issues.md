# Known issues

Problems we know about, have documented and are not fixing in BellBot. Each one has a GitHub issue labelled `known-bug`.

## 70B-thinking can stop mid-thought and return no answer ([#162](https://github.com/Calonca/BellBot/issues/162))

**Model-side.** `apertus-v1-5-70b-thinking` on Keera writes its reasoning inline, between `<|inner_prefix|>` and `<|inner_suffix|>`. No request parameter turns reasoning on or off or bounds its length; only the prompt decides. On open-ended prompts it reasoned for 438–4096 tokens (8.8 s, 36.7 s, 67.4 s). In one of three trials it reached `max_tokens` before closing the thinking block, so the reply held no answer at all.

**What the guest heard.** With the open thinking stripped, the answer was empty, and the job spoke the fact guard's generic caveat: "Opening hours and prices are worth checking before you go."

**What BellBot does.**
- A job whose answer is only the generic caveat is dropped, not spoken (#155).
- **Mitigated by the durable retry.** A reply whose thinking never closed, or that is empty after the thinking is stripped, is turned into a retryable failure of that model step (`durableRetryExtension` in `src/server/src/agent/jobs.ts`, an `afterResponse` hook). pi-durable then retries it under its own policy: the attempt is journaled, the backoff sleeps durably, and a restart resumes on the right attempt. Attempt 2 doubles `max_tokens` when that still fits the budget; the last attempt runs on plain `apertus-v1-5-70b` with 400 tokens. Each attempt shows as `job.retry {attempt, reason, model, maxTokens}` in the trace and the Voice flow.
- Each thinking attempt's `max_tokens` is sized to the budget left (about 55 tokens/s, keeping 12 s for the retry), so the attempts end inside the job budget.
- The job budget counts only time the server ran the job (`spentMs`, journaled every 2 s). A restart rebases the deadline instead of failing the job as `failed/budget`.
- 70B-thinking stays the big model. The bug stays listed here: the model still runs out of tokens, and the retry only recovers from it.

**For the presentation.** The thinking variant can spend its whole token budget thinking and return nothing. A reasoning-budget parameter, or forcing the thinking block closed at the limit, would fix it at the source.
