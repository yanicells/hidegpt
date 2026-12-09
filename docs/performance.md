# Performance

Three checks keep regressions from landing quietly, and the bench measures the rest. All of
it runs the app against a fake provider; nothing contacts a real service.

## What to run

| When                                                             | Run                                                                             | Takes             |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------- |
| Always (CI runs both)                                            | `pnpm test` (the wire-size budget), and the bundle-size budgets after the build | seconds           |
| Before merging a change to the main process, preload or renderer | `pnpm bench:check`                                                              | about 3 minutes   |
| Before and after a change you want to claim is faster            | `pnpm bench --label before`, then `--label after`, then `pnpm bench:compare`    | 10 minutes a side |

CI's static job checks the bundle sizes (`node scripts/bench/run.mjs check --static`)
right after it builds: they need a build but no app, and a bundle is the same on any OS.
The rest of `pnpm bench:check` is a local step. It drives the app's real window (hidden),
and its counts were measured on macOS, the only platform the app ships for. CI has a macOS
job, but it runs the tests in a few minutes on a shared runner; the bench needs the
Electron binary (which CI skips downloading), about 3 minutes more, and budgets measured
on that runner, whose fonts and display may lay rows out differently from a Mac's. A macOS
`bench:check` job with its own budgets is a follow-up.

The bench, its phases and what each metric means are in
[scripts/bench/README.md](../scripts/bench/README.md).

## The wire-size budget

`src/shared/snapshot-patch.budget.test.ts` builds main's session state with a 300-turn
document open over a 500-document library, through the same functions the session
manager calls, streams one frame of text onto the last answer as a provider `item.delta` event,
and checks that the patch main sends for it is under 1 KB as JSON. It needs no app. It
fails if a streamed frame ever resends the whole answer, the library, or blocks that did
not change (for example, if appending text copied every block).

## The bench budgets

`pnpm bench:check` builds, launches the app once to fill its compile cache, then runs one
counts run of the bench session and compares it with
[scripts/bench/budgets.json](../scripts/bench/budgets.json). Each metric there has the
range it was measured in (`low` to `high`, over three or more counts runs) and two bounds:

- `max`, 10% over `high` (and at least 2 over it for a whole count), rounded up. Over it,
  the check fails: a regression.
- `min`, 10% under `low` (at least 2 under it), rounded down. Under it, the check fails
  too: the count fell, and the budget must be re-baselined so the gain is kept. Without
  this, a budget set before an improvement would let the whole improvement be lost again.

The check prints a table and exits 1 when a metric is over its max, under its min, missing
from the run, or not a count.

Only counts are budgeted. Times (`*_ms`) and instructions retired (`*_ginstr`) move with
load, and a budget on them would fail at random. Most counts come out exactly the same on
a busy machine. A few move between runs of one build, and two of them are bimodal.
`stream300.renders` read from 55,248 to 75,096 in seven runs, because a few heavy commits
(the library resent after a turn) land in the phase or not. `scroll300.commits` reads
about 115 to 150 or about 200 to 213, depending on how many scroll events land in one
frame. Three runs can miss a mode, so both set their own headroom (15% and 25%) and their
budgets were taken from four runs that include both extremes. They are loose backstops: they
catch a change that adds a large share of renders or doubles the commits per scroll, not a
small one; `renders_per_commit_p50` is the exact gate for streaming. `open.commits` reads
12 to 14 and the box reads move a few percent, which the range and the 10% cover.

| Metric                                             | What it guards                                                              |
| -------------------------------------------------- | --------------------------------------------------------------------------- |
| `open.commits`                                     | React commits while a document opens                                        |
| `stream300.recalcs`                                | style passes while an answer streams into 300 turns                         |
| `stream300.renders_per_commit_p50`                 | components the median streaming commit renders (exact: 7)                   |
| `stream300.renders`                                | all renders while it streams: a loose backstop                              |
| `stream300.box_reads`, `type_idle300.box_reads`    | boxes read from layout: the paginator measuring rows and lines              |
| `type_idle300.restyled`                            | elements restyled: rules (such as `:has()`) that restyle the whole document |
| `type_idle300.recalcs`                             | style passes while typing into a 300-turn document                          |
| `scroll300.commits`                                | React commits while the document scrolls                                    |
| `load_all.renders`                                 | renders while the older pages load                                          |
| `reopen.ipc_kb`, `reopen.renders`                  | what reopening the long document sends and renders                          |
| `mem_home.dom_nodes`                               | elements on Home with 500 documents                                         |
| `session.ipc_kb`                                   | every byte sent to the window over the session                              |
| `static.main_js_kb`, `static.renderer_entry_js_kb` | main's bundle and the renderer code loaded before first paint               |
| `static.renderer_css_kb`                           | all the renderer's CSS (a ratchet: its max only goes down)                  |
| `static.renderer_woff_files`                       | `.woff` files in the build, which Electron never loads (cap 0)              |

`stream300.renders_per_commit_p50` is the gate for renders per streamed frame. The median
commit ignores the few heavy ones that make `stream300.renders` move, and read 7 in every
run, so it is budgeted exactly (`headroom` and `slack` 0): one more component rendered per
commit fails it, one fewer makes it stale.

`session.ipc_kb` stands in for the per-phase byte counts of launch, `code30` and
`load_all`, which depend on timing: the library arrives as growing pages and is resent
after each turn, and those land in whichever phase is running. The session's total moves
by about 2%.

`box_reads` counts `getBoundingClientRect` and `getClientRects` on elements and ranges, in
the page's own world, as the React counter does. `restyled` traces Blink's style passes in
the renderer and sums `elementCount` over the `UpdateLayoutTree` events. The trace runs
only in the two typing phases, so its cost stays out of the others. Typing restyles the
same elements every time (89,727 in every run), so `type_idle300.restyled` is the restyle
gate; a streaming phase's count moved by half between runs and is not traced.

### Overrides

A metric in `budgets.json` can set its own `headroom` (instead of 10%), `slack` (instead
of 2), `cap`, an absolute max that the 10% rule never goes above, `ratchet`, which keeps
`--update` from ever raising its max, and `waiting`, a PR that meets the budget. `--update`
keeps all five.

A metric `waiting` on a PR is checked and shown, but does not fail the check: its row
reads, for example, `waiting on #88: OVER ITS CAP of 500 by 74.2`, and the check names the
PR. Once that PR merges, remove `waiting` and run `pnpm bench:check --update`; from then on
the budget fails like any other. No budget waits today: the entry cap waited on B3 (#88)
and `static.renderer_woff_files` (cap 0) on B2 (#91), and both are live since those merged.

`static.renderer_woff_files` counts the `.woff` files in `out/renderer`. Electron loads
woff2, so a `.woff` is dead weight; B2 removed all 36, and nothing else would notice
them coming back (with B2 in, dropping its `woff2Only()` from `electron.vite.config.ts` brings back 36).

A ratchet is for a size that may grow a little but should never be re-baselined upward
without a decision. `static.renderer_css_kb` is one: all the renderer's CSS, uncompressed,
in KiB. It started at 10% over what it measured (73.1 KB, so 80.5). Every `--update` takes the
lower of the old max and 10% over the new size: B2 brought the CSS to 68.3 KB, and the
re-baseline after it lowered the max to 75.2. When the CSS grows, the max stays. Only a hand edit of `max` in `budgets.json` raises it. (The B2 review dropped a fixed
67 KB target for total CSS, since UI work keeps adding real CSS; B2 is judged on its
`@font-face` CSS, at most 14 KB, instead.)

A cap is for a size a change brought down to a target, where 10% would let the gain erode.
A metric over its cap reads `OVER ITS CAP of 500 by 1.1 (a target set by hand)` in the
table, and the check ends with what to do: cut the bundle, or raise `cap` and say why.

`static.renderer_entry_js_kb` has a cap of 500, the B3 target. B3 (#88) took the entry
from 574.2 to 498.4 KB (510,284 bytes). The cap is checked against
the renderer JS the window loads before first paint: every `.js` file that
`out/renderer/index.html` names (the entry script and its modulepreloads), summed
uncompressed, in KiB (bytes / 1024). Lazy chunks do not count. With UI-18 and UI-17 on top of
B3 the entry measures 513,168 bytes, 501.1 KB, which the check fails as `OVER ITS CAP of
500 by 1.1`: lazy-load more, or raise `cap` and say why.

The stale rule does not make the cap redundant. B3 took the entry 13% down, under its
min (516.8), so the check failed as stale and asked for a re-baseline. But the re-baseline
alone sets the max 10% over the new size (548.3 for 498.4), so without a cap the entry
could grow back past the target. A smaller cut (under 10%) would not fire the stale rule at
all, and the max would have stayed at 631.7. The cap holds the max at
500 whatever the baseline; the min still follows the measured size, so a further cut is
still caught as stale.

## When a budget fails, or a count moves on purpose

An over-budget count is a regression until shown otherwise: `pnpm bench --label after` and
`pnpm bench:compare` against the base show where it came from, and
`pnpm bench:profile --phase <phase>` shows which code did it.

When a change moves a count on purpose (a feature that adds rows, or a fix that removes
renders), or the check says a budget is stale, re-baseline:

```bash
pnpm bench:check --update   # three counts runs; rewrites scripts/bench/budgets.json
pnpm bench:check --update --from a.json --from b.json --from c.json   # from runs on disk
```

Commit `budgets.json` with the change and give the old and new values in the PR. To budget
another count, add its name to `metrics` in `budgets.json` and run `--update`; it refuses a
metric that is not a count, and one a run did not measure. `--update` exits 1 when a build
is over a cap.

The budgets hold for the default session (500 documents, 300 turns, no CPU throttle); the
check refuses a run with other options. Only one bench runs at a time on a machine;
`bench:check` waits for one already running.

## Follow-ups

- A macOS CI job for `bench:check`, with budgets measured on that runner.
- A lockstep counts mode, where the fake server waits for each frame to commit before it
  sends the next characters, so every count is exact. T3 Code makes its render counts exact
  this way (its `scripts/render-metrics.ts` fails unless three runs agree). Then the
  remaining ranges could close and `stream300.renders` could be budgeted exactly.
