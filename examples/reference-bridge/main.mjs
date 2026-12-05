// Reference bridge example for prefledger.
//
// A fully fictional host application ("SketchForge", a dummy drawing app)
// shows how a host integrates prefledger:
//
//   1. register dimension schemas for its own contexts
//   2. translate host-side feedback into prefledger observation events
//      (explicit ratings, implicit signals, injected prefs, blamed attrs)
//   3. register explicit user rules with pin()
//   4. call select() and render the result into a prompt text
//   5. list learned preferences together with their reasons
//
// All names, users and data below are made up for this example.
// Run from the repository root:  npm run build && node examples/reference-bridge/main.mjs
import { PrefLedger, seededRng } from "../../dist/index.js";

// ---------------------------------------------------------------------------
// The bridge: the ONLY part that knows both the host's event shapes and
// prefledger's observation schema. Vocabulary normalization (mapping the
// host's surface forms to `value` keys) also lives here.
// ---------------------------------------------------------------------------

const RENDER_CTX = "studio.render";
const CHAT_CTX = "studio.chat";

let seq = 0;
const BASE_TIME = Date.parse("2027-01-01T09:00:00Z");
function nextId() {
  seq += 1;
  return `sketchforge-evt-${seq}`;
}
function nextTime() {
  return new Date(BASE_TIME + seq * 60_000).toISOString();
}

function registerSchemas(ledger) {
  // One exclusive dimension (values compete) in the render context...
  ledger.registerDimension({ context: RENDER_CTX, name: "render_style", mode: "exclusive" });
  ledger.registerDimension({ context: RENDER_CTX, name: "subject_tag", mode: "multi_label" });
  // ...and one multi_label dimension (values coexist) in a second context.
  ledger.registerDimension({ context: CHAT_CTX, name: "tone_tag", mode: "multi_label" });
}

// Host event: a finished render the user rated with a thumb button.
// `injectedStyle` is the style the app itself had proposed for this render.
function renderRatedToObservation(hostEvent) {
  const attributes = [
    { dimension: "render_style", value: hostEvent.style },
    ...hostEvent.tags.map((t) => ({ dimension: "subject_tag", value: t })),
  ];
  return {
    event_id: nextId(),
    observed_at: nextTime(),
    context: RENDER_CTX,
    outcome: hostEvent.rating === "up" ? "positive" : "negative",
    source: "feedback_button",
    injected_prefs: hostEvent.injectedStyle
      ? [{ dimension: "render_style", value: hostEvent.injectedStyle }]
      : [],
    attributes,
    evidence_ref: `render:${hostEvent.renderId}`,
  };
}

// Host event: the user saved a render to their collection without rating it.
// Saving is an implicit positive signal (weaker than an explicit rating).
function renderSavedToObservation(hostEvent) {
  return {
    event_id: nextId(),
    observed_at: nextTime(),
    context: RENDER_CTX,
    outcome: "implicit_positive",
    source: "implicit_action",
    injected_prefs: [],
    attributes: [
      { dimension: "render_style", value: hostEvent.style },
      ...hostEvent.tags.map((t) => ({ dimension: "subject_tag", value: t })),
    ],
    evidence_ref: `render:${hostEvent.renderId}`,
  };
}

// Host event: the user threw a render away immediately -> implicit negative.
function renderDiscardedToObservation(hostEvent) {
  return {
    ...renderSavedToObservation(hostEvent),
    event_id: nextId(),
    observed_at: nextTime(),
    outcome: "implicit_negative",
  };
}

// Host event: the user rated a render down and told the app exactly which
// aspect was at fault ("the composition tag, not the style"). The bridge
// passes that as `blamed`, so credit/blame concentrates there instead of
// being spread 1/K over every attribute of the render.
function renderBlamedToObservation(hostEvent) {
  const obs = renderRatedToObservation(hostEvent);
  obs.blamed = hostEvent.blamedTags.map((t) => ({ dimension: "subject_tag", value: t }));
  return obs;
}

// Host event: a chat reply in the assistant pane was rated / kept.
function replyFeedbackToObservation(hostEvent) {
  return {
    event_id: nextId(),
    observed_at: nextTime(),
    context: CHAT_CTX,
    outcome:
      hostEvent.kind === "reply_kept"
        ? "implicit_positive"
        : hostEvent.rating === "up"
          ? "positive"
          : "negative",
    source: hostEvent.kind === "reply_kept" ? "implicit_action" : "feedback_button",
    injected_prefs: [],
    attributes: hostEvent.tones.map((t) => ({ dimension: "tone_tag", value: t })),
    evidence_ref: `reply:${hostEvent.replyId}`,
  };
}

// Render a Selection into the text the host would prepend to a prompt.
function renderPromptText(sel) {
  const fmt = (refs) => refs.map((r) => r.value).join(", ");
  const lines = [];
  const style = sel.active.find((v) => v.dimension === "render_style");
  if (style) lines.push(`style: ${style.value}`);
  const tags = sel.active.filter((v) => v.dimension === "subject_tag").map((v) => v.value);
  if (tags.length) lines.push(`include: ${tags.join(", ")}`);
  const explore = sel.exploration.map((v) => v.value);
  if (explore.length) lines.push(`try: ${explore.join(", ")}`);
  if (sel.pins.positive.length) lines.push(`always: ${fmt(sel.pins.positive)}`);
  if (sel.pins.negative.length) lines.push(`avoid: ${fmt(sel.pins.negative)}`);
  return lines.join(" | ");
}

// ---------------------------------------------------------------------------
// The dummy host session.
// ---------------------------------------------------------------------------

const ledger = new PrefLedger(); // in-memory; a real host would use PrefLedger.open(path)
registerSchemas(ledger);

// The user rates a series of renders. They consistently like the "ink-wash"
// style and "landscape" subjects, and dislike the "neon-3d" style. Most
// renders were chosen by the user; the last few were proposed (injected)
// by the app itself, so their acceptance counts less.
for (let i = 1; i <= 40; i++) {
  ledger.observe(
    renderRatedToObservation({
      renderId: `r-${i}`,
      style: "ink-wash",
      tags: i % 6 === 0 ? ["landscape", "mountains"] : ["landscape"],
      rating: "up",
      injectedStyle: i > 36 ? "ink-wash" : undefined,
    }),
  );
}
for (let i = 1; i <= 12; i++) {
  ledger.observe(
    renderRatedToObservation({
      renderId: `n-${i}`,
      style: "neon-3d",
      tags: ["city"],
      rating: "down",
    }),
  );
}
// Implicit signals: two saved renders, one discarded render.
ledger.observe(renderSavedToObservation({ renderId: "s-1", style: "ink-wash", tags: ["landscape", "river"] }));
ledger.observe(renderSavedToObservation({ renderId: "s-2", style: "ink-wash", tags: ["landscape"] }));
ledger.observe(renderDiscardedToObservation({ renderId: "d-1", style: "neon-3d", tags: ["city"] }));

// One blamed rating: the style was fine, the "cluttered" tag was the problem.
ledger.observe(
  renderBlamedToObservation({
    renderId: "b-1",
    style: "ink-wash",
    tags: ["landscape", "cluttered"],
    rating: "down",
    blamedTags: ["cluttered"],
  }),
);

// Chat context: the user likes "warm" and "concise" reply tones.
for (let i = 1; i <= 36; i++) {
  ledger.observe(
    replyFeedbackToObservation({ kind: "reply_rated", replyId: `c-${i}`, tones: ["warm", "concise"], rating: "up" }),
  );
}
ledger.observe(replyFeedbackToObservation({ kind: "reply_kept", replyId: "c-k1", tones: ["warm"] }));

// Explicit user rules (Pin layer): never decay, never explored away.
// "warm" replies are a hard rule; "watermark" subjects are banned outright.
ledger.pin(CHAT_CTX, "tone_tag", "warm", "positive");
ledger.pin(RENDER_CTX, "subject_tag", "watermark", "negative");

// --- Selection + prompt rendering -------------------------------------------
const rng = seededRng(7); // deterministic output for this example
const renderSel = ledger.select(RENDER_CTX, { rng });
const chatSel = ledger.select(CHAT_CTX, { rng });

console.log("=== SketchForge (dummy host) — reference bridge ===");
console.log("");
console.log("Sample prompt text built from select():");
console.log(`  render: ${renderPromptText(renderSel)}`);
const pinnedToneValues = new Set(chatSel.pins.positive.map((r) => r.value));
const chatTones = [
  ...chatSel.pins.positive.map((r) => `${r.value} (pinned)`),
  ...chatSel.active.filter((v) => !pinnedToneValues.has(v.value)).map((v) => v.value),
];
console.log(`  chat tones: ${chatTones.join(", ") || "(none yet)"}`);
console.log("");
console.log("Selection detail:");
console.log(`  render pins:    +[${renderSel.pins.positive.map((r) => r.value)}] -[${renderSel.pins.negative.map((r) => r.value)}]`);
console.log(`  render active:  ${renderSel.active.map((v) => `${v.dimension}=${v.value}`).join(", ") || "(none)"}`);
console.log(`  render explore: ${renderSel.exploration.map((v) => `${v.dimension}=${v.value}`).join(", ") || "(none)"}`);
console.log(`  chat active:    ${chatSel.active.map((v) => `${v.dimension}=${v.value}`).join(", ") || "(none)"}`);

// --- Learned preferences with reasons ---------------------------------------
console.log("");
console.log("Learned preferences (with reasons):");
for (const ctx of [RENDER_CTX, CHAT_CTX]) {
  for (const v of ledger.listPreferences(ctx)) {
    console.log(
      `  [${ctx}] ${v.dimension}=${v.value}: status=${v.status} mean=${v.mean.toFixed(3)} ` +
        `alpha=${v.alpha.toFixed(2)} beta=${v.beta.toFixed(2)} obs=${v.observations}`,
    );
    console.log(`      ${v.reasons[3]}`);
  }
}
