# TASTE.md — design scars

Prior design rulings for the cctrace web UI. A scar is a rejection plus the
reasoning that killed it. Read this before any design verdict — these are
settled calls, not open questions. The *why* is the load-bearing part: a rule
with a why adapts to new cases; a naked ban fossilizes into style police.

The live rules are in `docs/design/ui.md`. This file is the graveyard behind
them — what we tried and rejected, so it stays rejected.

## 2026-12-28 scar: a link that opened somebody else's session
`/s/<id>` on a server that did not have the session showed its newest one, with
nothing said. A statusline printed the wrong port, and the reader was in
another project's conversation believing it was theirs. The fallback was
written for a stale id in the same run, where it was a kindness.
Now: the server looks the id up in the registry and sends the reader to the run
that has it. Nobody has it: "Session deadbeef is not in this run".
Reuse: a name that does not resolve is an answer. Showing the nearest thing
instead turns one wrong link into distrust of every page.
Expires: never.

## 2026-12-28 rejected: asking the user which account is which
The first build showed eight hex digits and a command to give them a name.
That was a chore handed to the reader for something the wire says in full:
the client asks its provider who it is every time it starts. It was wrong too.
The id came from the request, where the client goes on naming the old user after
its credentials were swapped: 15 of 187 recorded runs had the wrong account.
Now: the reply says who was charged, the provider's own answer says who that is.
Reuse: before asking for a fact, look for who already states it. And of two
places that state it, take the side that decides.
Expires: never.

## 2026-12-28 rejected: tips as prose
The cache tip was six lines with a definition, a price rule, a relative time
and an advice. It was also wrong: it said "0.1x input" of a model that charges
0.05x. Each sentence had been added for one confused reader.
Now: name and figure, a bar, at most six rows, no sentences. Words are
explained once, on the `?` card.
Reuse: a hover is asked for by someone who already knows what the thing is.
Print what is true of this one; a general rule beside a figure will one day
contradict it.
Expires: never.

## 2026-12-28 rejected: a copy button on every block
Each text block had one, shown on hover. Scrolling moved the blocks under a
pointer that stood still, so a button hopped down the page after the reader.
Now: the word `copy` at the end of an ask and an answer, and a hover needs a
pointer that moved.
Reuse: "on hover" also fires on scroll. Try every reveal with the wheel.
Expires: never.

## 2026-12-28 the jump rail is back, beside the text (narrows 2026-12-22 "buttons and pills over the text")
Taking the rail away was right about where it stood and wrong about whether it
was needed: "the jumps are keys" serves who knows the keys. The reader asked
for it back within the week.
Now: a column of its own to the right of the text, words with their keys when
there is room, glyphs when there is not, a row above the live line on a phone.
Nothing under it. A jump that leads nowhere is dimmed, and asks and errors
carry their count.
Reuse: when a control is in the way, move it before removing it.
Expires: if it ever covers a line.

## 2026-12-28 rejected: the text in the centre
With 46rem centred in a wide window the outline and the text it points at were
a hand's width apart, and the gap grew with the screen.
Now: the text starts beside the outline and the spare room is on its far side.
Reuse: centring is for a page with nothing beside it.
Expires: never.

## 2026-12-28 rejected: runs grouped by project by default (overturns 0.48)
The groups were ordered by their newest run, so "what did I just do" was the
first row of several groups. Projects are how the store is laid out, not what
the reader comes with.
Now: by time, and the workspaces are a strip of filters above it.
Reuse: grouping answers "where", order answers "when". Open with when.
Expires: never.

## 2026-12-22 rejected: the destination rail (overturns 0.48)
A 208px column down the left edge held the mark, a run card, four
destinations with counts and the page's chrome. Session then added its
outline beside it, so at 1440 the conversation began at x=548 and the first
prompt at y=425: two navigation columns before a word of content. The rail
existed to answer "what am I looking at", and one line answers that.
Now: one 44px bar, identity left, tabs as text, the same bar on both pages.
The conversation begins at x=300 and the first prompt at y=170.
Reuse: navigation that is always visible is paid for by every screen. Four
destinations are four words. And check the neighbours: a rail beside a view
that has its own rail is two rails.
Expires: if there are ever more destinations than fit a line.

## 2026-12-22 rejected: buttons and pills over the text (overturns "floating chrome is limited to the tail pill and the nav rail")
The jump rail hovered on the conversation's right edge with eight glyphs, and
the tail pill covered the line it was announcing. The rule limited floating
chrome instead of asking why there was any.
Now: the jumps are keys (`?` lists them) and the outline; new activity is a
line under the text that says how many steps.
Reuse: a control that has to be faint so it doesn't get in the way is in the
way.
Expires: never.

## 2026-12-22 rejected: the outline's spine, dots and context gutter (overturns 2026-07-20 "one shared gutter" and 0.51 item 17)
The unification was right, one row grammar for one thing, and then the rail
grew: a 30px occupancy track, a verdict dot, a prompt glyph, an arm for
branches, T0/T1 headers, SYS tags. Every mark was true and a healthy run was
a column of green dots. A mark on every row says nothing about any row.
Now: address, words, and a state only when it is not fine (error, failed,
weak cache). Occupancy is in the hover with its denominator and in the
Context view, which exists to draw it.
Reuse: mark the exception. If a healthy run lights up, the marks are
decoration.
Expires: never.

## 2026-12-22 rejected: role bars, and the wash on them (overturns 2026-07-20 user-turn emphasis)
Every message opened with a bar: role, "turn 03 . step 2", model, tokens,
time, a wire link. The user's got a faint accent wash because everything else
on the page was a bar too. Emphasis by tint failed because nothing around it
was quiet.
Now: the ask is the only block with a ground. The agent's words have none.
The margin holds the address, the right edge the cost and time, and the
receipt under the final answer says what the ask came to.
Reuse: if one thing must stand out, take the furniture off the rest before
adding any to it.
Expires: never.

## 2026-12-22 rejected: three spellings of one place
The outline said `01` and `.2`, the conversation "turn 01 . step 2", the
context view "turn 01 . step 2 ->", the tape `01`. Four surfaces, three
formats, and none could be typed into the URL.
Now: `3.4`, everywhere, unpadded, a link (`#/session/<key>/~3.4`).
Reuse: a name for a place is an address only if every surface prints the same
string and the URL accepts it.
Expires: never.

## 2026-12-22 rejected: a request row as pen, method, status and chips (overturns 0.48/0.51 row order)
The row opened with a stroke, then POST, 200, a category dot and
`/v1/messages?beta=true`, identical on almost every line, and the facts that
differ followed as chips at a different x on each row. Nothing could be
compared down the list, and nothing said what the request was for.
Now: a table. The step's address, what the model did, then model, tokens,
cache, cost and time under a header, grouped by the ask they served. Method,
url and status are in the evidence, and on the row only when it failed. The
pen sits beside the duration it draws.
Reuse: the first words of a row are the ones that differ between rows.
Expires: never.

## 2026-12-22 rejected: showing background traffic by default
On the demo trace 62 of 115 rows were telemetry, token counts and registry
polls. The list was complete and the reader filtered it by eye, every time.
Now: they start hidden behind "62 background hidden show", failures counted
in it; the choice persists, and a text filter searches them regardless.
Reuse: completeness is a click away and counted. It does not have to be the
first screen.
Expires: if background traffic is ever what most readers came for.

## 2026-12-22 rejected: one folded line per harness nudge (narrows 0.51 item 10)
Folding each nudge to one line was right for one nudge. The same token budget
and terminal caveat after every step is a line per step that never says
anything new.
Now: the recurring families are hidden behind one count on the facts line
that shows them in place. Injections, which happen once and carry something,
keep their line.
Reuse: fold what is long, hide what repeats, count both.
Expires: never.

## 2026-12-22 rejected: the tape at full height while reading (narrows replay-stage rev 3)
Five lanes, a clock and a gutter sat over the conversation permanently. Most
readers use the tape at rest to answer "how long, and where am I".
Now: at rest three lines in 48px (clock, asks, and one line where model,
tools and waiting lie end to end). The chevron and replay open every lane.
Reuse: an overview's resting form answers the resting question.
Expires: never.

## 2026-12-22 rejected: an inspector that opens itself
The Context view opened on the biggest node's full text, 44% of the width
spent on something nobody had picked. Now evidence opens on a pick, there and
everywhere. In Session the request behind a step opens beside the text
instead of navigating to another view and losing the place.
Reuse: a panel with a default pick is a panel answering a question nobody
asked.
Expires: never.

## 2026-12-22 scar: harness text on the human's ground
The first build of the ask's ground was checked on the demo trace and looked
right. On real traces it put a skill's body, codex's per-step clock, its
running shell sessions and grok's machine description on that ground: one
codex run of 264 steps read as 264 asks, and has 9. The old page had the same
misattribution and nobody saw it, because its emphasis was a tint.
Now: `harnessTurnKind` names them, and they never open a turn.
Reuse: stronger emphasis is a stronger claim. Before giving one kind of thing
a unique look, check the classifier behind it on real data from every client.
Expires: never; each new client wire shape can bring it back.

## 2026-08-24 rejected: the Context view as five stacked reports
The view shipped as head + chips, then `current composition`, `context
history`, `context events`, `context graph` — five equal-weight h4
sections down a 1100px ribbon on a 1440px screen. Three things were wrong
and only the third is about looks. (1) The page's own answer arrived
FIFTH: "what is eating my window" sat below the fold behind three
sections you had to scroll past. (2) The same six numbers were rendered
THREE times on the way there — the composition legend, the detail strip's
six tracked rows, and row 1 of the icicle — roughly 500px of vertical
space that said nothing new, plus a chips row repeating est/prompt/window
a fourth time. (3) 340px of the viewport was dead while a 17-bar chart
sat pinned at 9px per bar in a 1000px field, reading as broken rather
than small.
Why the ledger instead: the page has a real invariant — six categories
sum to the assembled window, chars/4 reconciles against the provider's
billed prompt, the whole sits against the model's limit — and a sheet
with a balance that must close gets a margin that states it and never
scrolls away. That kills all three at once: the balance is stated once
(margin), the answer is beside it (canvas, first viewport), and the width
is used. The ledger lines survive as the one LIST of the six because they
are the invariant the chart stops showing the moment you zoom; each line
is also the zoom control, so the margin is navigation, not decorative
totals (the staging's own named trap).
It also made the view match the product: requests is list|detail,
sessions is rail|convo. Context was the only full-width ribbon, and a
view that is shaped differently from its siblings reads as a different
product.
Reuse: state a number ONCE per view; if it appears in a headline, a
legend and a chart, two of the three are decoration. Rank sections by the
question the page exists to answer, not by the order the data was built
in. And when a surface has an invariant that must close, the invariant is
the layout.
Expires: if the categories ever stop summing to the whole — the margin
would then be reconciling nothing.

## 2026-08-24 rejected: the context decomposition as nested folds
The Context view's per-step breakdown shipped as six collapsible category
folds -> group folds -> item rows, each with a small weight bar. It was
correct and it was not a graph: a 200-row list that buried its own answer
(`Read x25 ~139k`, 54% of that window, sat somewhere in the middle of a
scroll). Renaming it "context graph" without changing the form would have
been the costume. Why the icicle instead: "what is eating my context
window" is a PROFILING question, this audience reads flame graphs
natively, and it is the one hierarchy chart whose labels stay legible --
and here the labels (Bash, Read, token budget) ARE the answer. A treemap
encodes area more honestly but can only whisper a label on hover; a
sunburst is the reflex this territory predicts and reads worse at every
level. The fold list did not die, it demoted: it is now the pane UNDER the
graph, scoped to the selected node and capped at the heaviest 15.
Reuse: when a surface is named for a form, it owes the form. If the answer
is "which of these is biggest", encode size as size -- a number in a list
makes the reader do the comparison the picture should have done. And check
what the neighbouring component already is: the composition bar directly
above was row 1 of an icicle all along, which is what made this the
page's own chart rather than a library's.
Expires: if the categories ever stop summing to the whole (a graph of
parts-of-a-whole is only honest while the parts are the whole).

## 2026-07-20 rejected: inline per-turn metrics on outline rows
Numbers (tokens, cost, ttft, duration) sat inline on each turn row next to the
message text. Why: they fought the text for the same pixels — the row's one
job is to say WHICH turn this is, and a scannable list dies when every row is
half numbers. Moved every metric to the instant hover; the row is now
`[dot] [ordinal] [message]`.
Reuse: on a scannable outline or list, one fact per row — the identity. Push
stats to hover. If a metric must be inline, the row stopped being an outline.
Expires: never at terminal density.

## 2026-07-20 rejected: labeling prefix-divergent exchanges "↩ rewound"
The wire detection (history diverges from the spine's prefix) fires equally for
/rewind, an edited message, AND ephemeral injected exchanges (the auto-recap is
injected, answered, then dropped). "Rewound" asserted a user action that often
never happened. Why: a label must state what was OBSERVED, never an inferred
cause. Renamed to "superseded" — this exchange left history; the possible
causes are listed in the hover, not asserted in the label.
Reuse: name displays by the observed fact, not the guessed reason. When one
signal has several causes, list them; don't pick one and assert it.
Expires: never (this is invariant #9, trustworthy representation).

## 2026-07-20 rejected: three row grammars in one session card
A session card stacked epoch rows (glyph + T0), turn rows (dot + ordinal), and
thread cards (kind chip + label + meta) — with spawned agent threads detached
at the bottom even though the spawning turn is known. Why: it didn't read as
one session; the eye couldn't follow a single structure through three layouts.
Unified into one rail — a continuous vertical line, every row a node on one
shared gutter (`.rgut`), agents attached as branch rows at their spawn turn.
Reuse: a container that represents ONE thing gets ONE row grammar and one
gutter. Attach children on the same rail; never stack sub-layouts for kinds.
Expires: never.

## 2026-07-20 rejected: hard colored border for user-turn emphasis
User turns were set off with a hard accent-colored border on the role bar. Why:
edges read as chrome, and accent (blue) is reserved for interactive elements —
an accent border on a non-interactive role bar miscommunicates "clickable."
Replaced with spacing + a faint accent WASH (no edge).
Reuse: emphasize with space and a low-mix wash, not a hard border. Reserve
edges and full accent for interaction.
Expires: if accent stops meaning "interactive."

## 2026-07-22 rejected: ui.md over-claiming its own rules
The design bible said "type scale 11/12/13px only" and "one accent … nothing
else gets color," but the shipped, defensible reality has a 9-10px micro-tier
(badges/labels/tags), a 16px wordmark, and purple for notable-event folds
(subagent/skill/MCP). Why: the bible is a contract the next contributor reads
before touching UI — a rule stricter than the good code mis-teaches, and
someone "fixes" the code down to the false rule or adds a fifth color thinking
four is fine. Reconciled ui.md to the built reality (rules 2 and the type-scale
standing decision).
Reuse: audit the rules against the shipped code, not the code against a stale
rule. A design bible that lies is worse than none. When code and doc disagree
and the code is defensible, the doc is the bug.
Expires: never.

## 2026-07-28 scar family: surfaces asserting knowledge they don't have
Three instances caught in one review batch (sj): a served saved trace showed
a live/offline WebSocket dot ("offline" on a finished document reads as an
error); the view picker listed timestamp filenames as if they identified
anything; and a "time travel" rebrand was proposed for replay (a metaphor
claiming more than the feature does). Fixed as: page mode "view" (document
semantics, no live framing), identity-first picker rows (client · session ·
first prompt, stamped at capture time), rename cut.
Reuse: before shipping any surface, ask what it CLAIMS vs what it KNOWS. A
status dot claims liveness; a filename claims identity; a name claims a
capability. If the claim exceeds the observation, the surface is lying —
same rule as the wire reconstruction (superseded, not "rewound").
Expires: never.

## 2026-12-26 dropped: the Claude Design System as our material
Adopting it whole (2026-09-02) fixed a real mess: one scale, one set of
tokens, measured values. It also made two products by thevibeworks look like
claude.ai with a different logo, down to the clay. Replaced by the house
material (docs/design/house.md), which ccx carries too.
What the swap taught: a color with ONE meaning is a test of the data. Clay
meant "brand", so it could sit anywhere and be right. Orange means "a human
did this", and within an hour it had exposed four places where cctrace
credited the client's own text to the user.
Reuse: borrow a system to learn its discipline, then spend it on a language
of your own. Give the loudest color the narrowest meaning.
Expires: if a color starts to mean two things.
