# Design language: the cctrace web UI

The UI's job is to make wire traffic legible to a person under time pressure:
a reader at 01:00 asking why the last turn cost $2.40. Every rule here serves
that reader. What each view does is `web-ui.md`; what we tried and rejected,
and why, is `TASTE.md`.

The material (color, type, the mark, the tape) is the house's, shared with
ccx: `house.md` says what it means and `src/web/house.css` holds it. This
page is what cctrace adds.

## The frame

- One bar, 46px: the mark, `project / title` with the client's glyph and the
  live state, the tabs as text, then totals, find, replay and one overflow
  menu. The trace page and the runs page wear the same bar with the tabs in
  the same place. There is no navigation rail.
- At most two bands above the content: the bar, and one of {the tape, a band
  of controls}. A list's first row starts within 96px of the top, the
  conversation within 140px.
- Outline left (300px, closable), reading in the centre at a 46rem measure,
  evidence right. Evidence opens on a pick, never by itself. `Esc` closes the
  innermost open thing and never changes the view.
- Nothing floats over the text. No button rails, no pills. Menus, tips and
  the keyboard card are the only surfaces that overlay, and only while asked
  for.
- One selection. The step picked in one view is the step the others show.

## Words

- An address is `3.4`: ask 3, step 4, 1-based, never padded, always mono,
  always a link. It is the only spelling of a place in a run.
- A title is what a run was ABOUT: its session title, else the human's first
  prompt. Never the client's name, never a hash. Ids live in the identity
  menu and in hovers, where they can be copied.
- Sentence case. No tracked capitals. Operator controls are lowercase words
  (`tail`, `select`, `purge`).
- Wire vocabulary is never softened: `cache_read`, `stop_sequence`,
  `max_tokens` read as they do on the wire.
- Name what was observed, not the guessed cause ("superseded", not
  "rewound"). Unknown is written as unknown: `unattributed`, "The prompt is
  not in this trace", an empty cell. An estimate wears `≈`, or says so in its
  hover.
- What is hidden is counted, in place, and the count is the control ("62
  background hidden show", "14 harness notes hidden, show").

## Rows

- A list is rules between rows, never cards. One row is one line. It never
  cuts a value in half: columns leave whole, in a decided order, as the pane
  narrows (container queries, because evidence narrows the pane, not the
  window). Figures on a facts line wrap onto a line nobody sees, last first.
- A table has a header, aligned columns, and right-aligned tabular mono
  numbers. A column that is empty for most rows is not a column.
- An outline row says WHICH step: an address, words, and at the right edge a
  state only when there is one to report. No numbers; they are in the hover.
- The human's ask is the heading of its turn: an orange key in the margin, a
  hairline of ink above. A long ask is set as text, not as a heading. The
  agent's words sit on the page. Work is one line per step: what it did, then
  the numbers that are not zero. The final answer is never folded or boxed.
- Harness text is faint. It never gets an orange key, and it never opens a
  turn unless the model answered it. That includes what a client posts in the
  user's name: lists of tools and skills, compaction instructions, the query
  of a web search.

## Color

- `house.md` decides: orange is the human, ink the machine, blue the reader,
  red a failure. A caution (a cut context, a quota at 75%) is ink and words.
- No colored left borders and no tinted bubbles. Red is a word.
- Who had the clock: the model is grey, its tools are ink, waiting is a rule.
  A magnitude split into parts (cost, storage) is one ramp of ink, so it can't
  be read as a second set of categories.
- The six window categories use the `--d-*` inks, and "user messages" is
  orange because it is the human's words and only those (`ctxTextCat`).
- Both themes come from one `light-dark()` line per token. Never write a color
  in a rule or a script; name a token.

## Type and geometry

- Seven sizes: 11, 13, 14, 15, 16, 17 for an ask, and 24 for the one display
  number a view may have.
- Request rows are 26px, run rows 30px, outline rows 24px, asks in the
  outline 30px. Under 760px everything tappable is at least 40px.

## Motion

The cursor of a live run. Everything else is instant: jumps, folds, arrivals.
While replaying, the playhead moves because time does.

## Live

Terminal semantics. At the end of the conversation the page follows; anywhere
else it holds still and counts what arrived on a line under the text ("3 new
steps below"). Deadlines are absolute times, because a rendered page can't
keep counting; the live line at the bottom is the one place that may count
down, because it redraws every second.

## Hover

- One tip for the page (`data-tip`; a plain `title` is folded into it): a
  heading line, `key: value` rows, `---` for a divider, `> ` for what a click
  does. 400ms delay.
- A tip on truncated text leads with the full text. A tip never restates what
  the row already says.
- A closed tool line gets a peek instead: 250ms, the input and the first
  lines of the result, fixed to the viewport so nothing under the pointer
  moves. Never both.

## Keyboard

`/` finds. `j` `k` walk whatever the view lists, `Enter` opens, `Esc` closes
the innermost. `[` toggles the outline. `?` lists the rest. Every key is a
faster way to something the pointer can also reach.

## When adding UI

Does it help someone read a trace faster? Can it be words on an existing line
instead of a new element? Does it work in a snapshot with no server, in both
themes, at 390px, from the keyboard? If any answer is no, redesign it first.
The styles are four files under `src/web/`: `house.css` (shared with ccx,
never edited here alone), `frame.css` (shared by the two pages), `page.css`,
`dashboard.css`. Change the rule; don't add a later one that
overrides it.
