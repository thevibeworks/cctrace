# Filtering

How a reader narrows a list in cctrace. The runs page is where the rules were
worked out; every list follows them. The reason stands with the rule, because
the next list will not look like this one.

## The question first

A reader opens the runs page to find "the one from this morning", then "the
ones of this project", then "the ones on that account". So:

1. **A list opens in time order, newest first.** Time is the one order nobody
   has to learn, and the run you want is nearly always recent. A run that is
   live is the newest thing there is, whenever it began. Grouping by workspace
   or client is a choice, and it is remembered.
2. **The values stand on the surface.** The workspaces are a strip under the
   bar, in the list's own order. A closed menu hides both what can be chosen
   and that something was chosen.

## What a press does

3. **One press: only this. The same press again: all.** Going from one
   workspace to the next is the common move, so it is one press, not "remove
   that, add this". Ctrl, Cmd or Shift adds a second value.
4. **`All` is a value like the others** and is pressed when nothing is chosen.
   There is always exactly one place to look for "am I filtered?".
5. **Values of one kind are OR, kinds are AND.** Two workspaces and one account
   means either workspace, on that account.

## What the reader can trust

6. **A count is a promise.** The number on a chip is the number of rows a press
   on it will show. It is counted under every OTHER filter, never under its
   own kind: with `one` chosen, `two 1` still means one row.
7. **Values hold their place.** Choosing does not reorder the strip, and a
   chosen value with no rows left stays, with its 0. A thing that moves when
   it is pressed cannot be pressed twice.
8. **What is hidden is counted, and the way out stands beside the count.** An
   empty result says which filter emptied it and offers to clear it.
9. **The state is the URL.** Reload, back, a second tab and a link to a
   colleague show the same rows. How the list is grouped is a preference, not
   part of the question, so it stays out of the link.

## Reaching it

10. `/` goes to the text filter, `[` and `]` step through the workspaces, `Esc`
    clears. Each does what a pointer can also do.
11. A strip that has more scrolls sideways: a wheel, a finger, the arrow keys.
    The cut edge fades on the side that has more, and only there. The chosen
    chip is scrolled into view, and nothing else moves the strip.

## Where it applies

| List | Text | Values | In the URL |
| --- | --- | --- | --- |
| Runs | title, prompt, project, client, account, session id | live, workspace, account | `/dashboard#runs?q=&live&ws=&acct=` |
| Requests | url, status, headers, bodies | category | `#/requests?q=&cat=` |

Not there yet, and the next places for it:

- **Context, Events**: the kinds of event are pressed one at a time and have
  counts, but the choice is lost on reload.
- **Context, Stream**: has no values on the surface; category would be the one.
- **Storage**: projects are bars, biggest first. The same strip would let one
  workspace be carried over from Runs.

Not a filter: Find, in Session. It lists places in one text, in reading order,
and must not hide the text around them.
