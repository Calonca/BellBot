# Known issues

Problems we know about, have documented and are not fixing in BellBot. Each one has a GitHub issue labelled `known-bug`.

## 70B-thinking can stop mid-thought and return no answer ([#162](https://github.com/Calonca/BellBot/issues/162))

**Model-side.** `apertus-v1-5-70b-thinking` on Keera writes its reasoning inline, between `<|inner_prefix|>` and `<|inner_suffix|>`. No request parameter turns reasoning on or off or bounds its length; only the prompt decides. On open-ended prompts it reasoned for 438–4096 tokens (8.8 s, 36.7 s, 67.4 s). In one of three trials it reached `max_tokens` before closing the thinking block, so the reply held no answer at all.

**What the guest heard.** With the open thinking stripped, the answer was empty, and the job spoke the fact guard's generic caveat: "Opening hours and prices are worth checking before you go."

**What BellBot does.**
- A job whose answer is only the generic caveat is dropped, not spoken (#155).
- Research jobs retry once with plain `apertus-v1-5-70b` over the same gathered facts when the thinking is unfinished or the answer is empty.
- 70B-thinking stays the big model.

**For the presentation.** The thinking variant can spend its whole token budget thinking and return nothing. A reasoning-budget parameter, or forcing the thinking block closed at the limit, would fix it at the source.
