# Reference bridge example

A small, fully fictional host application ("SketchForge", a dummy drawing
app) that demonstrates how a host integrates **prefledger**:

1. **Registering dimension schemas** — an `exclusive` dimension
   (`render_style`) and `multi_label` dimensions (`subject_tag`,
   `tone_tag`) across two contexts (`studio.render`, `studio.chat`).
2. **Converting host feedback into observations** — explicit thumb ratings,
   implicit signals (saving a render = `implicit_positive`, discarding it =
   `implicit_negative`), proposals the app itself injected
   (`injected_prefs`), and one rating where the user blamed a single
   attribute (`blamed`), so blame is not spread over the whole render.
3. **Explicit rules** via `pin()` (a positive pin and a negative/ban pin).
4. **Selection** via `select()`, rendered into a sample prompt text.
5. **Listing preferences with reasons** via `listPreferences()`.

All names, users and data in this example are made up. No real application
or user data is referenced.

## Run

From the repository root:

```sh
npm run build && node examples/reference-bridge/main.mjs
```

The example uses the in-memory storage adapter and a seeded RNG, so the
output is deterministic.

## Layout

- `main.mjs` — the whole example. The bridge functions
  (`renderRatedToObservation`, `renderSavedToObservation`,
  `renderBlamedToObservation`, `replyFeedbackToObservation`) are the only
  part that knows both the host's event shapes and prefledger's
  observation schema; in a real host this is where vocabulary
  normalization (mapping surface forms to `value` keys) also lives.
