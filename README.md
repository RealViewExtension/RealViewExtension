# RealView
Chrome Web Store: https://chromewebstore.google.com/detail/realview-engaged-views-fo/nagdbmdfcaofcfgmaflmflbcbbfdddjo


A Chrome extension that makes YouTube Studio show **engaged views** — the older definition of a
view, counted after roughly 30 seconds of watching — everywhere it normally shows the newer Views
figure. It also colours the analytics graphs red.

---

## Setup

You need Google Chrome, version 111 or newer. That is any Chrome from the last couple of years.

**1. Unzip the file.** Unzip `RealView-extension.zip`. You will get a folder called
`RealView-extension`. Put it somewhere permanent, such as Documents. Chrome loads the extension
from this folder every time it starts, so it must not be moved or deleted afterwards.

**2. Open Chrome's extensions page.** Type `chrome://extensions` into the address bar and press
Enter.

**3. Turn on Developer mode.** The switch is in the top right corner of that page.

**4. Click "Load unpacked".** The button appears in the top left once Developer mode is on.

**5. Choose the folder.** Select the `RealView-extension` folder itself — not the zip file, and
not a file inside it. RealView now appears in your list of extensions.

**6. Check it worked.** Go to <https://studio.youtube.com> and open Insights (Analytics, on a
channel that still has the older layout). The main card should read "Engaged views" instead of
"Views", and the graph should be red.

The number will be lower than the Views figure you saw before. That is expected, and is the whole
point: it leaves out people who clicked away within the first few seconds.

### Turning it on and off

Click the RealView icon in the Chrome toolbar. You may need to click the puzzle-piece icon first
and pin RealView to see it. The popup has five switches:

- **Use engaged views** — the main switch. Turn it off and Studio behaves exactly as it normally
  does.
- **Red charts** — the graph colour. It only applies while engaged views are being shown; with
  the switch above turned off the graphs go back to YouTube's own blue.
- **Top recent videos on the dashboard** — the card listing the ten videos the latest upload is
  ranked against. It also needs engaged views to be on.
- **Update notice on Studio** — the small card that appears in the corner of Studio once after an
  update. Turn it off and only the toolbar badge says there is something new.
- **Log to the console** — for diagnosing a problem. Leave it off for normal use.

After RealView updates itself, a small red **1** appears on the toolbar icon, and the next time you
open Studio a small card in the bottom corner says what changed. The card slides away on its own
after a few seconds, or sooner if you close it. Closing it clears the badge, exactly as opening the
popup does, while a card that went away by itself leaves the badge where it is, so the popup still
has the list for you to read later. If you would rather not see the card at all, turn **Update
notice on Studio** off and the badge alone will tell you. Nothing opens on its own: no tab, no
notification, no page.

### Things worth knowing

- Chrome shows a "Disable developer mode extensions" warning each time it starts. That is normal
  for any extension installed this way, and can be dismissed. RealView keeps working.
- RealView only runs on studio.youtube.com and does nothing on any other site.
- No data is sent anywhere. The extension asks YouTube's own analytics service for the engaged
  figures using your existing signed-in session, and shows them in place of the raw ones. Those
  figures are held in memory only and never written to disk. The only things saved are your four
  switches and a note of which version's changes you have seen. The
  [privacy policy](PRIVACY.md) has the details.
- If YouTube's analytics service fails to answer, RealView keeps showing the last engaged figures
  it got, for up to fifteen minutes, rather than switching back to the raw count.
- Your channel is not modified. This changes what Studio shows you; other people see nothing
  different.
- If a page ever looks wrong, switch **Use engaged views** off and reload. Studio returns to
  normal immediately.

---

## Why

YouTube changed the definition of a view in 2025: a view is now counted the instant playback
starts, rather than after roughly 30 seconds of watch time. The old definition survives in the
analytics API under the name `ENGAGED_VIEWS`, but Studio leads with the new one everywhere.

On the channel this was built against the difference is real: over 365 days the raw count was
953 and the engaged count 938; over 28 days, 60 against 47; over 7 days, 24 against 11.

## What it covers

- **Analytics** — the headline metric card, its comparison figure and daily chart, the sentence
  above the cards, and every table's view column. Channel, video and playlist scopes.
- **The Insights overview** — the page Studio now opens Analytics on, for a channel and for a
  single video (`/analytics/hub_overview`). The main Views card with its graph, axis and the
  figure shown on hovering each point; the 48 hour views card; Watched right now; Top content;
  and the views row of the latest-video card. Each converted card is renamed in the same step,
  and the two lists are put in order by their engaged figures. See
  [The Insights overview](#the-insights-overview) for how, and for what is left raw.
- **The other Insights tabs** — the Content tab (`/analytics/hub_content`): the Views card under
  each of its Videos, Shorts and Live filters, counted for that kind of content alone; the chart
  that splits views by kind of content under All; and the Top videos, Top Shorts and Top live
  streams lists. On a video's Reach tab, the small Views tile.
- **Realtime** — the 48-hour card, including its hourly chart and its top-videos table, queried
  over exactly the hours the card draws. The card is recognised by its shape, a chart of time
  buckets with a table beside it in the same card, not only by its name, and each table follows
  the chart nearest to it, so two realtime charts on one screen keep their own windows.
- **Channel dashboard** — the summary card and top content.
- **Content tab** — the video list's lifetime view counts.
- **Traffic sources, countries, devices, age against gender and the rest** — the tables that break
  views down by something, one dimension or two, including the ones that report only each row's
  share rather than the views themselves; those shares are worked out again from the converted
  figures. A table split two ways is asked for split the same way, and each row takes the figure
  for its own pair of names. A card that repeats the same breakdown once per kind of content -
  the All, Videos, Shorts and Live tabs - is asked about one kind at a time, so the Shorts tab
  gets the Shorts figures rather than the channel's. A kind RealView cannot name to the query
  endpoint, such as podcasts, is left raw rather than filled with the whole channel's numbers. Traffic *detail*
  rows — a search term, a linking site — are asked for one kind of source at a time, since the
  server refuses a query that does not say which kind it means; the row names carry that as a
  prefix. A table listing sources *and* their details together — "YouTube recommendations" with
  "YouTube Home" beneath it — is rebuilt from both levels at once, since the server answers each
  on its own but not the two together.
- **View counts a card keeps for itself** — the retention curve reports a video's views alongside
  its own figures rather than as a metric column, and the latest-video card reports each of its
  metrics as a row naming the video once at the top. Both are converted.

- **The latest-video ranking** — "6 of 10", and the list of recent videos behind it. Studio ranks
  the newest video against recent uploads over the same stretch of each one's life, counted in
  raw views. RealView asks Studio's video list for each one's publish time, measures every video
  over that same span from its own start, reorders the list by engaged views and renumbers it.
  Videos that tie share a place, as Studio does it. If any video in the list cannot be dated, the
  ranking is left exactly as the server sent it rather than half rebuilt.

  That span is the newest video's age to the minute, and each video is counted hour by hour over
  it rather than as one total. The hour a video's window ends inside is worth the minutes of it
  that video has lived through — the same arithmetic the charts use — so all ten figures move as
  the hour passes rather than standing still and then jumping together when it turns over. The
  newest video's window ends at this moment, so the hour it is living through counts for
  everything it holds. Past a fortnight the hours become too many to ask for ten times over and
  the whole-hour total stands instead. A video the server will not break down by hour is asked
  for again as a single total, which costs that one video its hour-by-hour detail and nothing
  else: the total covers the window rounded out to whole hours, so it is scaled back to the span
  the others were counted over, as if the views had fallen evenly across it. Publish times never
  change, so the video list is only fetched once and every later card is dated from what is
  already known.

  The card beside the ranking also carries the server's judgement of the same figures: a typical
  band and an arrow saying whether this video sits above it, inside it or below it. Both were made
  from raw views, so once the ranking is engaged they are redone from the same engaged figures —
  the band becomes the middle half of the list, and the arrow follows from where the video's own
  figure lands in it. If the verdict changes, the sentence the server wrote for the old one
  ("Looking good! This video is performing as usual") is dropped rather than left to contradict
  the arrow. A row the server did not judge is left unjudged.

  Studio only shows the full list in a panel opened from the "9 of 10" row, and that panel will
  not open on a phone. So once the ranking is engaged, RealView also draws it on the channel
  dashboard as a **Top recent videos** card, in the same column as the latest-video card: the
  span the videos are measured over, then each video's place, thumbnail, title and engaged
  views, with the latest upload highlighted. Tapping a video opens its analytics. The titles come
  from the same video list lookup that dates the videos. The card is only drawn from a ranking
  that was fully rebuilt (or remembered from one that was), never from raw figures, and if the
  latest-video card cannot be found on the page the dashboard is left as Studio drew it.

Any card that mentions views and had nothing converted inside it is taken at its word, and the
wording on that screen is left as Studio wrote it.

A screen is only relabelled once every figure on it has really been converted, so a raw count is
never captioned as an engaged one. Two things are exempt: sparklines - a run of time buckets split
by something else - which carry no caption and are not worth rebuilding, and the "views are counted
differently now" notices, which name the metric without reporting any figure.

Because a card can arrive after the screen it belongs to, that verdict can be withdrawn: a later
response that leaves figures raw puts Studio's own wording back.

`relabel.js` corrects the wording on the analytics screens (an address holding `/analytics` or
`/insights`), the dashboard and the video list —
and only once the interceptor confirms the numbers on that surface really changed.

## How it works

Studio's data comes from `https://studio.youtube.com/youtubei/v1/`, over `XMLHttpRequest`. The
endpoints expose the metric to the client to different degrees, so RealView uses a different
technique for each:

| Endpoint | What it serves | Technique |
| --- | --- | --- |
| `creator/get_channel_dashboard` | The channel dashboard | Both at once: the queries it names are asked for the engaged metric and renamed back, and the figures its cards keep for themselves are substituted |
| `yta_web/join` | Queries Studio composes itself | Same |
| `yta_web/get_screen` | Analytics screens, including the realtime card | The request names no metric and the server always answers raw, so the response is held and its figures are substituted |
| `yta_web/get_cards` | Analytics card data | Same |
| `creator/list_creator_videos` | The Content tab's video list | Same, except no engaged figure exists in the response at all, so lifetime counts are looked up per video |
| `browse` | The Insights overview, over `fetch` | The response is a page already laid out, figures as text. Each card that can be recognised is rebuilt whole from figures asked of `join` |

Where a request names its own metric, asking for a different one is enough and the answer is
renamed back so the caller's own bookkeeping still lines up. Where it does not, RealView holds
the response, reads which figures came back as `EXTERNAL_VIEWS`, asks `join` — in a single extra
request per screen — for the engaged equivalent of exactly those figures over exactly the same
dates, and substitutes the numbers.

### Substitute the figures, keep the names

Studio matches a card's configured metric against the columns it receives, and **a column it
cannot find makes it discard the entire screen** — which shows up as an analytics page that
renders its tabs and then nothing else, forever. So a substituted column keeps the name Studio
configured for it, and only the numbers change.

The one exception is the key metric card, where the tab's configured metric and the figure it
labels both live in the same payload: those are renamed together, which is why that card says
"Engaged views" on its own. Everywhere else the wording is corrected in the page by
`relabel.js`, and only once the interceptor confirms every figure on that screen really was
converted.

### The Insights overview

Studio's redesigned Insights pages are not built from the analytics endpoints. The whole page
comes from `youtubei/v1/browse`, requested with `fetch` rather than `XMLHttpRequest`, and it
arrives ready to draw: every card is a view model holding its figure as text already formatted
("4.3M"), its chart as a list of points, a hover card per point, and the marks on its axis.
Nothing in it names a metric that could be swapped, and nothing the extension read before ever
saw it, which is why 1.8.5 left the page entirely raw.

So `fetch` is read for that one address. A response that is not an Insights page is handed back
without being parsed. For one that is, each card is recognised by its shape and by the link it
opens when clicked, which names its entity, metric and period in plain enumerated values
whatever language the page is in. The engaged figures are asked of `join` in a single request,
signed with the headers of the page's own request and carrying the context read out of its
(compressed) body, and each recognised card is written again:

- **The main Views card.** A day-by-day chart is asked for over exactly the days it draws; the
  figure above is their sum. A video's "since published" chart is a running total, rebuilt from
  the same day and hour buckets as on the other screens. The axis keeps as many marks as Studio
  drew and is spaced to the new tallest point, and every hover card is rewritten. The mark
  beside the figure - above, below or about the usual - is judged again from the channel's own
  engaged history, and only where Studio drew one. The band Studio draws behind a
  since-published line is dropped, since it was modelled on raw views.
- **48 hour views.** Asked for by the hour over the hours the bars cover.
- **Watched right now.** Each video over those same hours.
- **Top content.** Each video over the period the card names.
- **The latest video's views.** From the hour the video was published, which the video list
  supplies, to this one - not its whole life, since a video can be watched before it is published.

A figure is written back in the style of the one it replaces: in full where Studio wrote it in
full ("113,196"), shortened to one decimal where Studio shortened it ("837.0K"), cutting the
decimal off rather than rounding it, as Studio does.

The cards refresh themselves through the same address, and so do the period buttons, so a
refresh is converted exactly as the first load was.

The other tabs of these pages are built from the same cards, with three differences. Missing
the first of them is what once left the Content tab's card renamed and redrawn over a figure
that was still raw:

- **The figure is not always written large.** The Content tab writes it medium and the small
  tiles beside a tab's main card write it small, so it is found by where it stands - the first
  figure in the card outside its chart - and not by its size. A chart card whose figure cannot be
  found is left whole: redrawing the line and renaming the card would caption a raw figure as
  engaged. A small tile has no header and is named in its body, in the same word as its line, so
  that is where it is renamed.
- **A card can be narrowed to one kind of content.** The Views cards under the Content tab's
  Videos, Shorts and Live filters say so in the link they open (`ur_dimensions`, `ur_values`),
  and every query for such a card - its days, the history behind its mark, a list beside it -
  carries the same restriction. A narrowing this does not know how to ask for leaves the card
  raw rather than filled with the whole channel's figures.
- **One chart can hold a line per kind of content.** Under All, the Views card draws Videos,
  Shorts and Live as three lines named only in words. The engaged days of each kind are asked
  for, and so are the raw ones: a line is given to the kind whose raw days it draws, which
  needs no translation and no trust in the order. A line that matches no kind, or could be
  either of two, leaves the card raw. The total beside each name and the rows of each hover
  card are matched to their line by that shared name.

A chart is only filled a day at a time where its points are a day apart, and a point Studio
sent with no figure at all - the days before a channel's first view, on a lifetime chart - is
left empty rather than drawn as a nought.

Each card stands alone. One whose query fails, or that this cannot place, is left exactly as
Studio sent it, with Studio's wording. That currently includes the cards that break views down
by something named only in words - traffic sources ("How viewers find your content"),
demographics, geographies: their rows carry a translated name and no identifier to ask about,
so they keep the raw figures and still say Views. The Content tab's Typical views card is left
raw as well. The drilldown each card opens is one of the
older screens, and is converted as those are.

The wording of these cards is corrected in the payload, together with the figures, so
`relabel.js` leaves them alone: a verdict reached for some other screen must not caption them.

If the conversion has not finished within twelve seconds the page is served as Studio sent it.

### Charts that run to this moment

A video's "since published" chart plots a running total rather than each day on its own, and its
last point is the figure as it stands now.

Both the line and the figure above it are built from the same list of time buckets, so the two
cannot disagree: the figure is their sum, the line is their running total. The buckets have to be
at least as fine as the chart's own points — such a chart draws several points inside a single
day, and a day-sized bucket cannot say how much of that day had accrued by each of them. Hours
are used for a window short enough to make that sensible, days plus today's hours for anything
longer, since the daily store trails the live one by hours, which on a day-old video is most of
its views.

Two rules of the query endpoint shape this, both found by experiment: a query with no dimension
at all is refused over a clock-time range, and an hourly one is refused unless its window lands
on whole hours.

### One refused query is only one refused query

The server fails an entire request when any single query inside it is unsupported. A batch that
comes back with anything missing is therefore sent again — first as a group, in case it simply
did not arrive, then a query at a time, which is what finds the one the server will not accept.
An unsupported query then costs only itself rather than every figure on the screen.

All of that happens inside one time budget, which grows with the number of questions the screen
asks: a screen wanting a dozen tables is given longer than one wanting two, and a backend that
hangs still cannot hold the page. Running out of time is treated as slowness rather than
malfunction, so it does not count towards standing the extension down.

An answer with no rows in it is not a failure either: it means there were no engaged views in
that window, so the table reads zero rather than staying raw.

### A query that fails is not the last word

A query that fails no longer costs its figures outright, and no longer costs them again for the
next minute — a failure used to be cached exactly like an answer, so every request for a minute
afterwards was handed the refusal without anyone asking again. Only answers are remembered now.

A question that cannot be answered is answered from the last figures it really got, for up to
fifteen minutes. A stale engaged view is still an engaged view, so a card built from one is still
telling the truth about which metric it is showing; and since the caller simply gets a table, every
surface benefits alike — screens, cards, the dashboard, the video list. Past fifteen minutes the
query answers with nothing, the figures stay raw and the wording says raw, exactly as it would have
before. The latest-video ranking is remembered the same way, but as a whole: the order, the places
that tie and the typical band beside it all come out of one list of figures, so the card is put
back together from that list rather than mixing remembered figures with fresh ones. Its own
queries are deliberately left out of the memory kept per question, which they would otherwise
hit — a ranking's windows are rounded out to whole hours, so the same ten questions are asked all
through an hour — because one video answered from ten minutes ago beside nine answered from this
minute is a list that describes no moment at all.

Meanwhile the query is asked again in the background — five seconds after it failed, then fifteen,
then sixty, and then it is left alone. Those retries never touch the page and never answer anybody:
whoever asked has already had its answer, raw or remembered. They exist so that the next time
Studio asks the same question, the answer is already waiting. A retry that fails is not counted as
a fault, since nothing was waiting on it.

### The typical range

Studio compares a figure against a band it calls typical, and the server only models that band
for raw views: ask it for the engaged one and it answers with nothing, which is what turned the
dashboard's arrow into "Comparison not available".

So RealView leaves the typical query as Studio wrote it — that also keeps watch time's own band
intact — and replaces the views part with a band worked out from the channel's own engaged
history: the same number of days over each of the preceding eight periods, reduced to a middle
value and a quartile range. Fewer than four periods with data and the comparison is dropped
rather than guessed at.

### A column the swapped query already answered

The dashboard's own queries have their metric swapped on the way out, so their answers arrive
already engaged — over whatever window the server chose for each of them. The top-content list is
one: the server picks its videos and counts them over the last 48 hours. Those columns must not
be converted again on the way in, because the second pass would use the request's own 28-day
window and overwrite the right figures with wrong ones. A column that came back already engaged
is recognised and left exactly as answered.

### A screen that names no period

Most screens name the period they want in the request. The Audience screen does
not: it asks with a channel and nothing else, and the period it settled on
appears only in the answer, under `layout.desktopLayout.selectedTimePeriod`. A
screen with no period has no date range, and a table with no range cannot be
asked about, so every table on that screen would stay raw. The range is
therefore taken from the response when the request is silent.

### Speed

The obvious way to write this costs a round trip: fetch the screen, then fetch its engaged
figures. RealView avoids that. The screen request names the period it wants
(`ANALYTICS_TIME_PERIOD_TYPE_FOUR_WEEKS` and friends), so the date range is known *before* the
response arrives and the engaged query is fired at the same moment as the screen request rather
than after it. The guess is checked against the response and anything it missed is filled in.
Results are cached for a minute, so switching tabs and flipping between periods you have already
looked at costs nothing at all.

### Not lying is the design constraint

Renaming a metric without replacing the numbers is easy, and produces a Studio that claims to
show engaged views while displaying raw ones. RealView never does this:

- Any query that fails, or does not answer in time, is abandoned: its figures fall back on the last
  ones that question really got, and on the raw response once those are a quarter of an hour old.
  A screen can never be left waiting on this extension.
- A card is only renamed when its figures were really replaced.
- The daily chart is dropped rather than left drawn from raw views under an engaged label.
- The "views are counted differently now" notice is removed from converted cards, since it
  describes a metric they are no longer showing.
- A table broken down by two dimensions is rebuilt from an answer split the same way, matched on
  the pair of names that identifies each row. If the answer cannot be lined up, the table is left
  alone rather than half-converted.
- An error from Studio itself is relayed exactly as it arrived, so Studio's own retry and error
  handling behave as they would without the extension.

### Never blocking a screen

Holding a response means the extension is briefly responsible for delivering it, so every way
that could go wrong is closed off:

- Anything unexpected thrown inside the extension is caught, and the request goes out untouched
  rather than throwing into Studio's networking code.
- Two watchdogs guarantee an answer: one if the conversion never finishes, one covering the whole
  exchange. A screen cannot end up waiting on this extension.
- After two faults of the extension's own making, it stands down for the rest of the page and
  Studio serves its own figures. A systematic problem costs the engaged numbers, never the page.
- Standing down means sending nothing of its own: no queries, no retries, not even a video lookup.
  A batch already in flight when the limit is reached is not split up and sent again a query at a
  time either; whatever it came back missing simply goes unanswered. Figures already remembered
  are still substituted, since that costs no request, and everything else is left raw and
  labelled raw.

## Red charts

The red is a signal that a figure is an engaged view rather than Studio's own, so it is tied to
the conversion: turning engaged views off puts the graphs back to YouTube's blue whatever the
colour switch says, and the popup dims that switch to show it no longer applies.

Studio draws its charts as inline SVG with the colour written into `stroke` and `fill`
attributes, which a stylesheet rule outranks. `charts.css` recolours them by class and by
attribute value, so it catches the line series, the area fill, the realtime bars and anything
else painted in the default accent colour, whether that blue is written as `rgba()`, `rgb()` or
hex, in an attribute or an inline style. Everything is scoped to an attribute the settings
bridge writes, so turning the option off restores Studio's palette with no cleanup.

## Diagnosing a problem

Turn on **Log to the console** in the popup; each converted response reports what it changed, and
any fault reports why it gave up.

The same switch reports what RealView does not recognise, which is the first thing to look at
after a Studio update:

- `cards: ...` names the cards a response carried. A name that is new is a card Studio has added
  or renamed.
- `left raw by an unfamiliar card: ...` names a card whose figures are reported in a shape that
  is not converted.
- `not handled: /youtubei/v1/...` names a Studio request that no converter reads, once per
  address.
- `requested with fetch, which RealView does not read: ...` names an analytics request made with
  `fetch`. Of the requests Studio makes that way only the Insights overview's is read, so a
  screen that moves to `fetch` stays raw until the interceptor is taught to read it.
- `insights cards: ...` names the cards an Insights overview carried, and `insights converted`
  lists which of them were rebuilt and which were left because their query failed.

There is also a switch for narrowing a problem down to one surface. In the console on any Studio
page:

    chrome.storage.sync.set({ skip: 'screen,cards,videos,join,insights' })

Any subset of those names is left entirely alone until you set it back to `''`.

## Files

| File | Runs in | Purpose |
| --- | --- | --- |
| `manifest.json` | — | Manifest V3 declaration |
| `interceptor.js` | page context | Swaps and substitutes the view figures, and rebuilds the Insights overview's cards |
| `bridge.js` | isolated world | Mirrors saved settings onto `<html>` |
| `relabel.js` | isolated world | Corrects the wording Studio writes itself |
| `charts.css` | isolated world | Paints the charts red |
| `toast.js` | content script | The once-per-update card in Studio's corner |
| `topvideos.js` | content script | The "Top recent videos" card on the channel dashboard |
| `popup.html` / `popup.js` | popup | Five switches, stored in `chrome.storage.sync`, and the what's-new section |
| `background.js` | service worker | Marks an update unread, puts the badge on the icon, and answers the card's two messages |
| `changelog.json` | popup | What changed in each version, newest first |

Developers can point **Load unpacked** at this repository's `src` directory instead of the
packaged folder.

## Tests

    node test/interceptor.test.js
    node test/changelog.test.js

`test/harness.js` stands up a miniature Studio — a scripted `XMLHttpRequest`, a document element
carrying the settings, an event target — and loads `src/interceptor.js` into it unmodified. The
suite covers each conversion technique, the parallel query, the cache, the four-second deadline,
a failing query, the figures one is answered from and the quarter of an hour they last, the retries
behind it, an error from Studio, the disabled state, the exact event sequence a rewritten response
is delivered with, an exception inside the extension, and the fault limit standing the extension
down — still serving what it remembers and asking for nothing. The Insights overview is covered
through a `fetch` the harness hands in: cards in the shapes Studio sends, asked for with a real
`Request` whose body is compressed as Studio's is, and checked card by card - the figure, the
points, the axis, the hover cards, the wording, the order of a list, and that a card whose query
fails comes back exactly as it was sent. The Content tab's cards are covered the same way: a
figure written medium, the kind of content every query is narrowed to, the chart with a line
per kind, a small tile, and each case that must be left raw.

`test/changelog.test.js` checks `src/changelog.json` itself — every entry has a three-number
version, a real date and some plain-English changes, the entries run newest first with no version
twice — and that the newest entry is the version in `manifest.json`, which is what fails when a
release bumps the version and forgets to say what changed. It also loads `src/background.js` with a
fake Chrome and checks what an update, a second update nobody read, a fresh install and a browser
restart each do to the badge, along with the answers it gives the card's two messages: which entry
it hands over, that it hands it over only once per version, that the switch and a read changelog
both keep it quiet, that closing the card clears the badge, and that a message meant for somebody
else is left unanswered.

### Releasing

1. Bump `"version"` in `src/manifest.json`. A bug fix moves the third number up by one. A new
   feature moves the middle number up by one and leaves the third where it is, so 1.5.4 becomes
   1.6.4. The third number carries on counting and is never reset.
2. Add an entry at the top of `src/changelog.json` with that version, today's date and a line per
   change, written for whoever uses the extension rather than whoever wrote it — what they will see
   differently, not which function changed.
3. Run both test files. `test/changelog.test.js` fails if step 2 was skipped.

## License

[GPL-3.0](LICENSE). Use it freely; if you distribute a modified version, its source must be
published under the same license.
