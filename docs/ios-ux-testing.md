# Real iOS UX testing for morph (2026-05-31)

We kept "fixing" the keyboard/nav on the blind: desktop Playwright **cannot**
reproduce iOS Safari's layout-viewport vs visual-viewport split, so a green
desktop test told us nothing about the device. We also couldn't even tell whether
a deploy *reached* the device. This doc records the options evaluated and the
chosen, in-place harness.

## Options evaluated

| Option | Real iOS fidelity | Cost / blockers | Verdict |
|---|---|---|---|
| **A. iOS Simulator (Xcode)** | Partial — Simulator Safari runs WebKit, but the software keyboard is off by default (uses the Mac HW keyboard) and its layout/visual-viewport + keyboard timing still differ from a device; PWA-in-standalone keyboard behavior is exactly the fidelity we doubt. | Heavy: Xcode ~7–12 GB download + install on this Mac (none today), plus non-trivial automation against Simulator Safari (WebDriverAgent/appium). | **Rejected** — large install for a sim that may still not reproduce the device-only bug; worst effort:fidelity ratio. |
| **B. On-device telemetry verdict harness** | **Highest available** — runs on the CEO's actual iPhone, the exact device showing the bug. | ~zero: extends the `clientLog` sink we already ship. One manual trigger (open PWA, tap an input). | **CHOSEN** — see below. |
| **C. Cloud real-device (BrowserStack / LambdaTest / Sauce)** | High — real iOS Safari, scriptable. | Paid subscription; **needs user budget approval** ("付费需批"). Setup + tunnel to the local relay. | **Deferred** — revisit if we need automated/CI real-device runs; pursue only with approval. |

**Decision: B now, C later if budget is approved. A not worth it.**

## The harness (Option B)

Two halves:

1. **On-device telemetry** (`web/src/lib/clientlog.ts` + `kb_geom` in `App.tsx`):
   - every event is stamped with `BUILD_TAG` → tells us *which bundle the device
     is actually running* (delivery check);
   - `kb_geom` (fired on input focus `+400ms` and on `visualViewport` resize)
     measures the real geometry and emits a **verdict**: `pinned` (bool),
     `gap = screenH − tabBottom`, plus `kbUp`, `standalone`, `innerH`, `vvH`,
     `vvTop`, `tabTop`, `tabBottom`, `screenH`, `realH`, `kb`.
   - Events POST to the relay → `relay/data/client-events.log`.

2. **Reader** (`relay/scripts/nav-verdict.mjs`): turns the log into a one-line
   PASS/FAIL for both **delivery** and **nav-pin**.

### How to run

```sh
# 1. Deploy (bumps bundle + BUILD_TAG, CF purge)
cd web && npm run build

# 2. On the iPhone: open the morph PWA, then TAP a text input (chat box, or an
#    Asks/Drafts field) so the soft keyboard opens. That fires kb_geom.

# 3. On the Mac — read the verdict (optionally assert the deployed build tag):
node relay/scripts/nav-verdict.mjs --expect <BUILD_TAG-of-this-deploy>
```

Output:
- **DELIVERY** — the `boot` build tag the device reported (+ age). With `--expect`,
  PASS iff it equals the just-deployed `BUILD_TAG` → proves *activated bundle ==
  deployed bundle* (no stale boot). This is how we confirm the SW delivery fix.
- **NAV PIN** — latest keyboard-open `kb_geom`: **PINNED** iff `gap ≤ 8px`,
  else **LIFTED `<gap>`px** (the bug). `gap ≈ 0` ⇒ nav at the physical bottom,
  keyboard merely covering it.

Exit code 0 = both checks pass, 1 = pending/fail (scriptable for Nerve).

### Why this breaks the blind loop
The verdict comes from the **real device**, deterministically, with one tap — no
guessing from desktop. Any future nav-CSS change is gated on this harness flipping
NAV PIN to PINNED on the device, **not** on a green desktop Playwright run (which
is necessary-not-sufficient). Until then, **nav CSS is frozen** (in-flow bar).
