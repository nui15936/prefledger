# prefledger — language-agnostic specification (v1)

This document defines the data model and formulas so the library can be
re-implemented in any language. Terms: a **host** application sends
**observation events** to the core; the core maintains **aggregates** per
(context, dimension, value) and answers **selection** queries.

## 1. Dimensions

A dimension is registered by the host before any event may reference it:

| field   | type   | notes |
|---------|--------|-------|
| context | string | hierarchical key, e.g. `image.generation`, `chat.coding` |
| name    | string | dimension name within the context |
| mode    | enum   | `exclusive` (values compete) or `multi_label` (values coexist) |
| gamma   | number | optional per-dimension discount, 0.85–0.99 |

Values are open vocabulary. The core treats `value` as an opaque key;
normalization/aliasing is the host's responsibility. Events referencing an
unregistered (context, dimension) MUST be rejected.

## 2. Observation event

| field          | type     | notes |
|----------------|----------|-------|
| event_id       | string   | unique; re-delivery is a no-op (idempotency) |
| observed_at    | string   | timestamp; ordering reference only, never used for decay |
| context        | string   | must match registered dimensions |
| outcome        | enum     | `positive` / `negative` / `implicit_positive` / `implicit_negative` |
| strength       | number?  | explicit weight; defaults by source/outcome (below) |
| source         | enum     | `feedback_button` / `implicit_action` / `llm_extract` |
| injected_prefs | list of (dimension, value) | attributes the system had injected into the output being judged |
| attributes     | list of (dimension, value), ≥1 | all attributes involved in the judged output |
| evidence_ref   | string?  | host-side provenance link |
| blamed         | list?    | if present, credit/blame concentrates on these attributes |
| voids          | string?  | tombstone: the referenced event_id is excluded on rebuild; the voiding event itself is not learned from |
| incognito      | bool?    | if true, the event is never recorded and never learned from |

Default strength when `strength` is absent: `feedback_button` → 1.0;
`implicit_positive` → 0.5; `implicit_negative` → 0.4.

Events with `source = llm_extract` never update aggregates directly; each
attribute becomes a **candidate** (§6).

## 3. Aggregation — discounted Beta-Binomial

Each (context, dimension, value) holds α ≥ 0, β ≥ 0, an observation count,
and a stored status (§4).

Crediting one attribute with weight `w` (0 < w ≤ 1) and outcome sign
`y ∈ {0, 1}` (1 = positive):

```
α' = γ^w · α + w·y
β'  = γ^w · β + w·(1 − y)
```

γ is the dimension's gamma, else the global default **0.90**. Because the
discount exponent scales with w, the steady-state cap of α+β is
≈ 1/(−ln γ), independent of the weight scale. There is no time-based decay.

### Credit assignment

Let `s` be the event strength. If `blamed` is present and non-empty, the
credited set is `blamed` and each blamed attribute receives `w = s / |blamed|`.
Otherwise the credited set is the distinct `attributes` and each receives
`w = s / K`, `K = |attributes|`.

### Injected-attribute multipliers

If a credited attribute appears in `injected_prefs`, its weight is multiplied:

| case | multiplier |
|------|-----------|
| positive / implicit_positive (acceptance) | 0.3 |
| negative with source `feedback_button` (explicit override) | 1.0 |
| implicit_negative | 0.3 |

Non-injected attributes are multiplied by 1.0.

### Exclusive-dimension competition

When an event with a positive outcome credits a value in an `exclusive`
dimension, every *other* value in the same (context, dimension) whose stored
status is `official` receives a simultaneous negative credit with weight
`w = competitionWeight · s` (competitionWeight defaults to 1.0; `s` is the
strength before 1/K splitting), under the same fractional-discount rule.

## 4. Status (stored, with hysteresis)

Status ∈ {`provisional`, `official`, `retired`} is persisted with the
aggregate and updated on every credit, using the *forward* regularized
incomplete beta `I_x(a, b)` on the posterior `Beta(α+1, β+1)`:

- → `official` iff `I_0.65(α+1, β+1) ≤ 0.05` **and** `α + β ≥ 8`
- → `retired` iff `I_0.45(α+1, β+1) ≥ 0.95`
- otherwise the previous status is kept (hysteresis band).

Decisions MUST use the forward function, not an inverse-beta solver
(divergence risk on extreme/non-integer parameters). Inverse beta may be
used for display only.

## 5. Selection

`select(context)` returns three bundles:

1. **Pins** — explicit user rules (§7): positive pins as always-apply,
   negative pins as a ban list.
2. **Active** — aggregates with status `official`, excluding muted values:
   `exclusive` dimensions contribute at most 1 value (highest posterior
   mean); `multi_label` up to a host-configured number.
3. **Exploration** — Thompson Sampling draws from `Beta(α+1, β+1)` over
   `provisional` values (at most N per dimension, default 1). With
   probability ε (default **0.04**) per dimension, `retired` values also
   join the sampling pool (re-exploration). Pinned values, muted values and
   negative pins (explicit strong dislikes) are never explored.

## 6. Candidate pool (LLM extractions)

A candidate is keyed by (context, dimension, value, polarity). It merges
into the aggregates when **2** real (non-LLM) observations with matching
key and matching outcome polarity have been observed; merging applies a
credit with weight `candidateMergeWeight` (default 0.5) under the §3 rule,
and is recorded as a log entry so rebuilds reproduce it. A candidate
expires when **50** further observations have occurred in its context
without merging. Candidate records are stored state and are not recomputed
by rebuild.

## 7. Pins

`pin / unpin / mute / unmute` operate on (context, dimension, value),
separately from learning. Pins never decay and are never exploration
targets. LLM extraction MUST NOT create pins. A muted value is excluded
from active and exploration selection.

## 8. Log, rebuild, parameters

All learning inputs are appended to an append-only log (observations and
candidate-merge entries), which is the source of truth. `rebuild()`
recomputes aggregates, statuses and per-context observation counts from
the log under the *current* parameters, excluding voided events.
Parameters are versioned; changing parameters plus `rebuild()` is the
rollback mechanism. Offline parameter tuning (e.g. by replaying the log
with a prequential log-loss objective) is a host/tooling concern built on
the same replay.

## 9. Default parameters

| parameter | default |
|-----------|---------|
| gamma | 0.90 |
| injected acceptance multiplier | 0.3 |
| injected implicit-negative multiplier | 0.3 |
| injected explicit-negative multiplier | 1.0 |
| official threshold / level | 0.65 / I ≤ 0.05, evidence ≥ 8 |
| retire threshold / level | 0.45 / I ≥ 0.95 |
| competitionWeight | 1.0 |
| exploration ε | 0.04 |
| candidate match threshold | 2 |
| candidate expiry | 50 context observations |
| candidate merge weight | 0.5 |
| default strengths | button 1.0, implicit+ 0.5, implicit− 0.4 |
