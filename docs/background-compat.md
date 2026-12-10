# Background mode on real sites: compatibility probe

How well background mode (Biclutch's agent tools running in the Obscura engine,
see `src/main/agent/background/README.md`) copes with popular public sites.
Measured on 2026-12-10, signed out, without filling in or sending any form.

## Summary

- **22 sites, 22 loads.** Every page came back from `Page.navigate` without an
  error, in 0.3 to 4.7 s (median 1.5 s). Engine start is not counted: 34 to 145 ms.
  A screenshot came back for all 22.
- **9 work well** for reading and moving around: Wikipedia, Hacker News, BBC
  News, MDN, react.dev, DuckDuckGo, the Google home page, LinkedIn's public
  pages, OpenStreetMap.
- **9 work in part**: GitHub (reads well, but the layout overlaps and a click
  opened the wrong page), Amazon (header and footer only on the home page),
  Booking.com, Reddit (very slow: the engine stayed at 100% CPU), Medium, X,
  YouTube, Twitch, and the Gmail sign-in page. On these, the page loads, but
  video, live updates, some content, or some clicks fail.
- **4 are unusable**: Stack Overflow (Cloudflare check, HTTP 403, never
  completes), eBay (HTTP 403 error page), Airbnb (stays on a grey loading
  skeleton), WhatsApp Web (the QR code never appears).
- Of 18 harmless clicks tried, 12 reached the intended page. One opened a
  different page than the link it clicked (GitHub). That matters most for
  agents: in the engine, the element a click hits is not always the element
  the snapshot named.
- The main causes are mostly engine limits that Obscura already tracks: bot checks
  that fingerprint the non-Chrome network stack, WebSockets and EventSource
  that are only stubs, no video, layout and hit-test errors, and pages that
  keep the engine's one JavaScript thread busy.

Background mode works for content sites with a server-rendered page. Leave bot-protected,
media, realtime and heavy-SPA sites in normal tabs (see "Recommendations").

## Method

- Engine: `obscura` from the `dhiva-labs/obscura` checkout at `d8031bb` (release
  build with rendering, built 2026-12-10), started by `ObscuraProcess` with
  Biclutch's own user agent on Linux (`Mozilla/5.0 (X11; Linux x86_64) ...
  Chrome/150.0.7871.250 Safari/537.36`, what `main.js` sets). The defaults were kept:
  no `--stealth`, no `allowPrivateNetwork`, an ephemeral profile, and no copied session.
- Driver: `createBackgroundDriver` from the current working tree, used as
  tools.js will use it: `openTab`, `settle`, `snapshot` (up to 5000 elements),
  `readText`, `captureImage` + `encodeJpeg` (that is, `screenshot`), `click`.
- The probe's CDP factory wrapped the real `CdpConnection` to also turn on
  `Network` events and add a read-only script that counts `WebSocket` and
  `EventSource` constructions, `serviceWorker.register` calls and uncaught
  errors. It also read `<video>` state, frame and shadow-root counts with one
  `Runtime.evaluate`. None of this is part of the product.
- Per site: one load, up to 4.5 s of settling, then the snapshot, the text,
  the facts and a screenshot. Next came one click on a same-site navigation
  link. The probe never clicked sign-in, account, cart, settings,
  download or vote links. After the click it waited up to 15 s for the address
  to change, and took a second snapshot. Then the tab and engine closed.
- One engine per site, six sites at a time (six engine processes, about 75 s
  for the whole run). This ran on a 12-core machine.
- The probe script is scratch (`.tmp/compat/probe.js`, git-ignored). It is not
  part of the repo. Its raw results and screenshots are next to it.

Caveats: one run from one network location outside the US, so some sites
answered with a regional domain or address. Results depend on the IP's
reputation and the time of day. The probe ran signed out, and copied
sessions may behave differently. There was no Chromium baseline in the same
run. The "readable text" and "breakage" calls come from the extracted text,
the screenshots and the counters above.

## Results

Load time is `openTab`: from `Page.navigate` until the engine reports the
load done, plus the driver's 300 ms settle. Elements is the snapshot's element
count (interactive and named elements, as the agent sees them). Text is
`readText` length after settling.

| Site | Kind | Loads (time) | Elements | Readable text | Harmless click | Screenshot | Obvious breakage |
|---|---|---|---|---|---|---|---|
| en.wikipedia.org (article) | reference | yes, 1.4 s | 543 | yes, 27k chars | yes ("Talk") | yes, faithful | none (an inline `<video>` does not play) |
| github.com/nodejs/node | code hosting | yes, 3.3 s | 538 | yes, 32k chars | **wrong target**: "Issues" opened a different page (see "Hit testing") | yes, text overlaps in tabs and file list | layout overlap; 2 s snapshot, 2.7 s screenshot |
| news.ycombinator.com | forum, static HTML | yes, 1.5 s | 167 | yes, 3.9k chars | yes ("new") | yes, faithful | none |
| reddit.com | forum, SPA | yes, 2.2 s (after a JS challenge it passed) | 59 | yes, 1.5k chars (feed) | partial: title changed to the new route, address and content did not; click took 27 s | yes, 7.6 s | engine at 100% CPU the whole visit (74 CPU-s in 75 s); `readyState` still `interactive` after settling |
| stackoverflow.com/questions | Q&A | HTTP 403, 0.3 s | 2 | no (Cloudflare "verification" page) | not tried (no links) | yes, challenge page | bot check never completes |
| bbc.com/news | news | yes, 2.2 s | 67 | yes, 8k chars | yes ("Sport") | yes, mostly faithful | a large empty grey block (probably an ad slot), minor overlap |
| amazon.com | shopping | yes, 0.5 s (HTTP 202 challenge, then 200) | 25 | header and footer only (0.6k chars) | yes ("Customer Service", 2.7k chars) | yes, empty middle | home page content missing |
| ebay.com | shopping | HTTP 403, 0.3 s | 0 | no (error page) | not tried (no links) | yes, error page | blocked at the first request |
| booking.com | travel | yes, 0.5 s (HTTP 202 challenge, then 200) | 112 | yes, 2.8k chars | no: a "Sign in, save money" overlay took the click | yes, small layout errors | 20 failed subresource requests |
| airbnb.com | travel, heavy SPA | yes, 4.0 s (regional redirect) | 12 | no (76 chars: nav only) | the logo link worked; same skeleton after | yes, grey skeleton | app never renders; one `HierarchyRequestError` rejection |
| google.com (home page) | search | yes, 1.0 s | 28 | yes (short page) | yes ("Advertising") | yes; a black box in the search bar; non-Latin language names as boxes | none for reading |
| duckduckgo.com (home page) | search | yes, 1.2 s | 161 | yes, 14.6k chars | no: the chosen "Help" link sits in a closed slide-out menu (likely the same in Chromium) | yes, faithful | none seen |
| youtube.com/watch | video | yes, 4.7 s | 8 | no (58 chars: player error) | yes ("Learn more") | yes, player error and skeleton | player: "Your browser can't play this video"; title, description and comments never render |
| twitch.tv | live video and chat | yes, 2.0 s | 163 | yes, 4.1k chars (channel lists) | yes ("Browse"; thin directory page) | yes, black player | no video; chat WebSocket opened, received nothing; `readyState` still `interactive` after settling |
| x.com | social, SPA | yes, 1.1 s | 21 | sign-in wall only | no: the ref went stale because the page re-rendered (retry would likely work) | yes, faithful | everything past the sign-in wall needs an account |
| linkedin.com | social | yes, 1.5 s | 96 | yes, 1.9k chars (public page) | yes ("People") | yes, faithful | public pages only |
| medium.com | blogging | yes, 1.5 s | 7 | yes (short landing) | partial: page and title became "About Medium", address stayed on `/` | yes, faithful | SPA route change not reflected in the URL |
| developer.mozilla.org (JS docs) | docs | yes, 1.5 s | 177 | yes, 18k chars | yes ("JavaScript guide") | yes; closed language and theme menus drawn open | 15 unhandled rejections; menus that should be hidden show (and appear in snapshots) |
| react.dev | docs, Next.js SPA | yes, 0.9 s | 130 | yes, 8k chars | yes ("Learn"; client-side route, URL updated) | yes, faithful | none |
| openstreetmap.org | map | yes, 1.4 s | 37 | yes (sidebar) | yes ("Communities") | yes, map tiles render | none seen (no map interaction tried) |
| mail.google.com | webmail sign-in page | yes, 2.4 s (to accounts.google.com) | 9 | yes (sign-in form) | not tried (only account and help links) | yes; button labels missing, grey blocks | rendering glitches; sign-in not attempted |
| web.whatsapp.com | messaging app | yes, 1.8 s | 3 | instructions only | not tried (no links) | yes, spinner where the QR code should be | QR code never appears, so the app cannot be used |

Engine resources per site (one engine each): peak RSS 73 to 371 MB (median
about 190 MB), and 0.2 to 74 CPU-seconds. Reddit used 74 CPU-s, Booking 19,
GitHub 17 and Twitch 17; every other site used under 10.

## Common failure causes and the Obscura limits behind them

Issue numbers below refer to the Obscura issue tracker
(<https://github.com/h4ckf0r0day/obscura/issues>). "AGENTS.md" is
`obscura/AGENTS.md`.

1. **Bot checks at the network layer** (Stack Overflow, eBay: HTTP 403 on the very
   first document request, before any script ran; Amazon, Booking and Reddit
   served JS challenges that the engine passed). Biclutch runs Obscura without
   `--stealth` on purpose (background README, "Where everything stays"), so
   requests go out through the default rustls client. Per AGENTS.md, the
   wreq/BoringSSL transport and the browser-identity protections come only
   with the stealth build. Related open issues: request header order differs from Chrome (#1355),
   `fetch()`/XHR send no `Sec-Fetch-*` headers (#1292), `navigator.userAgent`
   contradicts the User-Agent header (#481) and `navigator.platform` ignores an
   explicit user agent (#1807). Interactive challenges cannot finish: WebGL
   returns null and the Turnstile iframe is never created (#844). Amazon's empty
   home page is probably this too (a degraded page for a suspected bot). The
   help page loaded normally.
2. **SPAs that never leave their loading skeleton** (Airbnb; the YouTube watch
   page below the player). On Airbnb the page hit an unhandled
   `HierarchyRequestError` ("the new child element contains the parent").
   The site works in Chromium, so this is most likely an engine DOM bug: the
   reparenting guards or mutation argument order (AGENTS.md, "Gotchas"). No
   matching upstream issue was found, so it should be reported. Also related:
   module scripts that intermittently fail and strand SPAs on their boot
   splash (#1222), and load-gated navigation that returns the shell (#1337).
3. **Realtime features**: `WebSocket` and `EventSource` open but never deliver
   anything (#1038, #1629; background README, "Limits of the engine"). Twitch
   opened its chat socket and received zero messages. WhatsApp Web never
   shows its QR code. The probe saw no socket opened in the page's main world
   in the first seconds, so the app may stop earlier or open it from a worker.
   Its pairing may also need WebCrypto public-key algorithms that the engine
   does not have yet (#1289). Chat, notifications, live scores and
   dashboards will look frozen.
4. **Video and audio**: no media playback. Obscura's README lists media playback as
   incomplete, and opt-in playback is in progress (#1752). Every `<video>` the
   probe saw had `readyState` 0 and `canPlayType('video/mp4')` returned "".
   YouTube showed its "can't play" message and Twitch a black player.
5. **Layout and paint fidelity** (screenshots): overlapping text on GitHub's
   repository tabs and file list. Text widths are estimated instead of measured
   (#1650), and some inline boxes get no geometry (#722). Menus that should be
   hidden show on MDN (Obscura's README: long-tail CSS incomplete). Non-Latin
   scripts (Indic, CJK) show as boxes in screenshots (#606, #1606), though the text is right in
   snapshots and `read_text`. There were stray black boxes (Google's search bar, the Gmail
   page; possibly #1505, SVG `oklch()` colours painted black). Hidden menus
   also add noise to snapshots, because the elements are really laid out as
   visible.
6. **Hit testing** (GitHub): before the click, page-driver's own check
   (`coveredBy`) reported the centre of the "Issues" link covered by an
   `<img>`. Nothing covers it in the screenshot, and the trusted mouse click
   opened a page other than the link's target. The driver's DOM-click fallback
   only runs when the press reaches no element at all: its probe listens on
   `window`, so a press on any element counts. Here it reached the wrong
   element. Open issue: `elementFromPoint` ignores `z-index` among positioned
   siblings (#738). The text-width issue (#1650) also mentions broken hit testing.
7. **Busy pages stall the engine** (Reddit): one core at 100% for the whole
   visit, a 7.6 s screenshot and a 27 s click. Open issues: ad-heavy pages spin
   the renderer (#683), the browser can spin on every core and stop answering
   CDP (#1721), and CDP replies stall after load on script-heavy pages (#1242).
   Pages on one CDP connection share one JavaScript thread (Obscura,
   `docs/Connect-Puppeteer-or-Playwright.md`, "Current limits"). Biclutch puts
   every background tab on one connection (`cdp.js`), so one such tab slows
   all the others.
8. **SPA route changes that keep the old URL** (Reddit, Medium): after the click,
   the title and content changed, but `location.href` stayed the same. The
   driver reads `location.href` after every action, so the URL is what the page
   reports. No new document was loaded in either case, so these were
   client-side route changes. react.dev's client-side route change did update
   the URL, so this does not happen with every router. Obscura implements `pushState` with a virtual URL
   (`bootstrap.js`). The cause was not investigated, and no matching issue was found.
9. **Not engine-specific**: a stale ref after a fast re-render (X), and a link inside a
   closed slide-out menu (DuckDuckGo). The agent recovers by taking a new
   snapshot. Sessions held in IndexedDB or service workers are not copied
   (background README, "What is not copied"), so such sites will look signed
   out even when the person is signed in.

## Recommendations

**Good in background tabs**: server-rendered reading and navigation, such as
reference and docs sites (Wikipedia, MDN, react.dev), news articles, forums
like Hacker News, search home pages, GitHub for reading code and issues
(check where clicks land), and public profile or listing pages.

**Keep in normal tabs**:

- Sites behind bot protection (Cloudflare, Akamai, AWS WAF and similar), which
  includes most big shopping and travel sites (Stack Overflow, eBay,
  Amazon, Booking.com, Airbnb). Do not answer this by turning on Obscura's stealth
  features: the person's own browser is the right place for those sites.
- Video and streaming sites (YouTube, Twitch and others).
- Realtime and messaging apps: WhatsApp Web, chat, webmail inboxes, live
  dashboards, anything that needs WebSockets or server-sent events.
- Heavy client-rendered apps that may stall on a skeleton, or pin the engine
  (Airbnb, Reddit), especially when several background tabs run together.
- Anything where a mis-click is costly (forms that submit, purchases,
  deletions), because a click can land on another element. Sign-in pages never
  belong to agents anyway.

**Follow-ups for Biclutch** (not done here: those files are being changed by
other work):

1. `open_tab` with `background: true` should flag likely failures, so the agent
   switches to a normal tab: an HTTP 403/429/503 main document, challenge
   text ("Just a moment", "verification"), or a nearly empty snapshot (under
   about 10 elements and 300 characters) after settling. `docs/agent-mode.md`
   should tell agents to fall back when they see it.
2. Give each background tab (or each busy one) its own CDP connection, so
   one CPU-bound page cannot stall the others. Obscura runs separate
   connections on separate threads.
3. In background tabs, treat a non-empty `coveredBy` before a click as a
   warning: report it to the agent, or click through the DOM instead of the
   mouse. Then check that the address or page actually changed as expected.
   The background README says the fallback runs when "the press never reaches"
   the element. In fact it runs only when the press reaches no element at all
   (`pressStateOp` checks a `window`-level listener), so the README or the
   check should change.
4. Tell agents to prefer `snapshot` and `read_text` over screenshots in
   background tabs. Screenshots can show overlap, missing glyphs and black
   boxes that are not on the real page.
5. Report upstream: the Airbnb `HierarchyRequestError`, SPA route changes
   that keep the old `location.href` (Reddit, Medium), and hidden menus drawn open on MDN.
6. Re-run this probe after Obscura upgrades. Six engines in parallel cover
   these 22 sites in about 75 s.
