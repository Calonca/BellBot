# Known issues

Problems we know about, have documented and are not fixing in BellBot. Each one has a GitHub issue labelled `known-bug`. The **For the presentation** paragraphs are the talking points for the pitch: collect new ones here.

| Issue | Where it comes from | In one line |
|---|---|---|
| [#162](https://github.com/Calonca/BellBot/issues/162) | model | 70B-thinking can spend its whole token budget thinking and return no answer |
| [#172](https://github.com/Calonca/BellBot/issues/172) | model or gateway | any system message switches 70B-thinking's reasoning off |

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

## Any system message switches 70B-thinking's reasoning off ([#172](https://github.com/Calonca/BellBot/issues/172))

**Model or gateway side.** On Keera, `apertus-v1-5-70b-thinking` reasons only when the request has no system message. With any system message, even a single line, it answers directly with zero reasoning. No request parameter changes this: `reasoning_effort`, `enable_thinking`, `chat_template_kwargs` and `/think` were all tried.

**Evidence.** While building research jobs (#167), the same research request reasoned for 6,577–7,225 characters (about 35 s) as a single user message, and not at all with a one-line system prompt in front.

**What BellBot does.** Research jobs send one user message that carries the instructions and the gathered facts, with no system prompt. Quick jobs keep their system prompt on purpose, because they should answer directly.

**For the presentation.** Reasoning is switched by whether a system message is present, not by a documented parameter. Most agent frameworks always send a system message, so they silently get the non-thinking behaviour. An explicit reasoning switch, or a chat template that keeps thinking on with a system prompt, would fix it.
