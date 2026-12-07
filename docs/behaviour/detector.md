# Jev, the addressee detector

When a room burst addressed nobody directly, one native-choice decision call guesses who it is for
and whether someone would chime in. It never replies itself and never sees DMs.

Code: `src/life/intake.ts` `Intake.runDetector`; question, answer and draw in
`src/life/detector/decider.ts`; targets in `src/life/detector/catalog.ts`; history schema in
`src/shared/schemas/detector.ts`.

## When it runs

- A **person's burst** in a room fires and none of its messages was direct for anyone (no mention,
  reply-to-a-waifu, role, `@everyone`, name).
- A **waifu's own burst** (her lines in one place, 1.5 s quiet) fires and none of her lines was
  direct: the detector decides who speaks next. She is never a candidate for her own burst.
- Not when the app or the server is paused, when the forget records are unreadable (fails closed),
  when the current room has no enabled cast or no confirmed send-capable cast member, or when every
  candidate was already woken by a watch for this burst (one wake per message). A direct address
  to an unavailable/muted waifu still suppresses Jev rather than being handed to another waifu.
- DMs never go to the detector.

## Model and target

- One global target `detector.target`, default `openrouter:typesafe/jev-1.14` ("Jev"), plus an
  optional per-server override (`server.detector.target`; `""` = no detector in that server).
  Allowed forms: `openai:gpt-6-luna`, `openrouter:<model>[:free]` (yes/no-only models refused),
  `laya:english|multilingual|typed-decisions` (local).
- 30 s timeout per call. Each call writes one usage line with purpose `detector` (not counted in any
  waifu's daily budget). A missing key, an unlisted OpenRouter model or any failure throws and the
  fallback is used; it never retries in a loop (`AddresseeDetector.decide`).
- Its calls are captured with content in Activity (unlike life calls).
- The OpenRouter catalog and direct OpenAI decisions need that provider's key (**Settings →
  Providers**); these models only ever make this choice, never a character's turn.
- **Local Laya** (experimental): the checkpoints are listed, but Python and the weights are not
  bundled. Make a separate environment (Python 3.10+), install the runtime and point the host at it:

  ```sh
  python3 -m venv /absolute/path/to/waifus-laya-env
  /absolute/path/to/waifus-laya-env/bin/python -m pip install "laya==0.3.20" "torch==2.14.1" "transformers==5.19.0"
  DC_WAIFUS_LAYA_PYTHON=/absolute/path/to/waifus-laya-env/bin/python waifus restart
  ```

  (On Windows, the environment's `Scripts/python.exe`.) `DC_WAIFUS_LAYA_PYTHON` is host-local and
  can't be changed through remote settings. The first local call downloads public weights at a
  pinned revision. The decision benchmark found many Laya false positives: free and local is not
  reliable routing.

## Who it is offered (§24)

Only cast members who are **around** (`Intake.overBudget`). **Since 3.9.0 (§38):** with no
day schedule and no bed time, that is every cast member except one over her daily budget, at any
hour:

| Her state | Around? | `leftOut.why` |
|---|---|---|
| Under her daily budget (or none set) | Yes | — |
| Over her daily budget | Never | `budget` |

(Until 3.8.0 a busy block, her bed time and being asleep also left her out, with `busy`,
`bed time` and `asleep`; older history entries keep those reasons and still read.)

Also left out silently: waifus with no model, the author of a waifu's burst. Everyone offered is
shown as `availability: "awake"`. When nobody is around: **no call** (and no fallback), nothing wakes
or is deferred, history choice `nobody_around`.

Direct address still reaches someone who is not around through the router as usual (mention,
reply, name, DM) — never through Jev.

## What it sees

A JSON state (`detectorQuestion`; golden `tests/golden/__snapshots__/detector-state.txt`):

- `date`, `now` (local);
- `cast`: per candidate `option` (`waifu_<i>`), `id`, `names` (her name, display name, server
  nickname; ≤ 8), `persona` cut at 300 characters, `availability`;
- `chronologicalChat`: the room's last **12** messages (`actor` user/waifu, `name`, `time`,
  `minutesAgo` whole minutes before now, `date` when not today, `messageId`, `replyTo` = the author
  name a Discord reply answers, `imageText` from the OCR cache (≤ 4 images, 400 chars each), `text`
  ≤ 1,500 chars), newest kept, at most **8,000** characters in all.
- A forgotten person's old messages appear as name `someone`, text `(removed)`.
- Candidates are capped at 6 for Laya targets, 16 otherwise (`DETECTOR_MAX_CAST`).
- A waifu whose bot is not in the server, is timed out there (§41), or can't view the channel and
  send there (Send Messages in Threads for a thread), is never a candidate, never drawn and never woken for `all` (§39,
  `DiscordJsGateway.canPost`). Private threads additionally need membership or Manage Threads; a
  locked archived thread needs Manage Threads. An unknown access result (disconnected bot, missing
  cache or unavailable guild) is excluded, not assumed able. If no one is confirmed reachable,
  Jev and its fallback never run. Access and the current cast are checked at burst flush and again
  before inference; they are checked again before routing a detector/direct wake, including after
  a stagger delay. Mentions, name and `@everyone` do not wake her there either; her explicit watches
  retain their existing behavior. Logged once per place: `Life waifu not woken: her bot can't post
  there` (access denied or unknown).

## Choices

**`addressee`** (always asked) — instructions in `ADDRESSEE_INSTRUCTIONS`:

| Choice | Meaning | What happens |
|---|---|---|
| `waifu_<i>` | For that cast member | She gets a `detector` wake ("maybe for you") |
| `human` | For another person who is still around | Nothing, unless a chime-in is picked |
| `anyone` | Open to the room; one answer is enough. Also a message aimed at a person whose own last message is **30+ minutes** old (they are probably away); never a cast member, who is never away (§45) | One waifu drawn among those around (not watched), weight `3 × (1 + ln(1 + minutes since she last spoke here / 10))`, never-spoke = 24 h (`drawAnyone`) |
| `all` | The whole cast, or several together | Every waifu around here (not watched, not the author) gets a `detector` wake with `forAll` ("for all of you"), staggered 0–20 s when several |
| `none` | Not conversational (bot command, link dump, bare emoji) | Nothing |

The 30-minute "stale address" rule (people only, §45: a message aimed at a cast member, or an
unnamed follow-up to what someone was asking or pressing her about, stays hers however long ago she
last wrote) and the follow-up rule ("when a cast member has just been
talking with that person, an unnamed follow-up is for her") are instructions to the model, judged
from `minutesAgo`; there is no code-side timer. For a waifu's burst: her remark to a person → that
person (`human`), a question to another cast member → that one, a goodbye → `none`.

**`chime_in`** (asked only when some candidate is around and the room's chime-in interval allows
it) — `CHIME_IN_INSTRUCTIONS`: `waifu_<i>` for a candidate who would naturally join in, as a friend in
the group would, with something relevant, funny or interesting to add; `nobody` for private
matters, a personal moment between two people, plans, errands and logistics, or when none would
have anything to add (§43; until 3.10 `nobody` was favoured unless one "clearly would").

- Used only when the addressee answer is `human`. The picked waifu gets a soft `detector` wake with
  `chimeIn` ("people are talking: join in if you have something to add"); she may stay quiet.
- At most **one chime-in per room (channel or thread) every 10 minutes**, counted from when one was
  queued (`CHIME_IN_INTERVAL_MS`); after a restart the history file is consulted; re-checked after
  the call. A chime-in that the router does not queue (held, deferred) does not use up the interval.
- A malformed `chime_in` answer is ignored; the addressee answer stands.
- **After a cast member's burst** (§46): the other cast members answering her. The question is
  always asked (no room interval), with `CAST_CHIME_IN_INSTRUCTIONS` (would another awake cast member
  naturally answer or react, as friends in a group chat do: agree, tease, disagree, joke, ask, add
  something; `nobody` for a goodbye, a personal moment, or nothing to add), and used with the
  addressee `human` or `none`. At most **6 per room until a person writes there again**
  (`CAST_CHIME_IN_MAX`, in memory); they never use up the room's 10-minute interval, and after a
  restart the history's cast chime-ins (with `authorWaifuId`) don't count for it. The room loop guard
  still applies when set.

## Fallback (no target, or the call failed)

- A person's burst counts as `anyone` (`fallback:anyone`) when its newest message ends with `?`,
  or it is the first person's message in that room for 10 minutes (or nothing earlier is known);
  otherwise nothing (`fallback:none`) (`fallbackIsAnyone`).
- A waifu's burst wakes nobody (`fallback:none`).
- The `anyone` draw is the same weighted draw over the waifus around.

## After the answer

Every wake it produces goes through the wake router like any other (budget, per-user limit, room
loop guard for waifu-authored bursts). A detector wake carries every message
of the burst as lines, all labelled as the pick.

## History

`user/servers/<guildId>/detector-history.json`, the last **300** results per guild:
`{at, channelId, burstMessageIds, choice, probabilities, woke?, leftOut?: [{waifuId, why}],
authorWaifuId?, chimeIn?: {choice, probabilities, woke?}, target?, error?}`. `choice` is the model's
answer, `fallback:anyone`/`fallback:none`, or `nobody_around`. Served by
`GET /api/detector/history?guildId`; Rooms shows only the time of the last decision.

## Spec differs

- Before §24 (and in §4.3) the `anyone` draw weighted busy ×1 and asleep ×0 and `all` woke every cast
  waifu in the channel; as built only waifus around are candidates, all weighted ×3 ×
  recency, and `all` wakes only them. Since §38 "around" means "under her daily budget".
