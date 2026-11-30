# Remaining Implementation Items

## Server (3)

- [x] **Auto-laps computation endpoint** — Port `create_auto_laps`, `build_running_auto_laps`, `build_cycling_auto_laps` with interpolation logic (~150 lines of NumPy). The `/api/activities/:id/auto-laps` route exists but needs the computation.
- [x] **Elevation correction in records route** — Currently returns raw altitude. Need to batch-call an elevation API (Open-Elevation or Open-Meteo) and return `corrected_altitude` in the response.
- [x] **Pause-removed elapsed time in records route** — Fetch timer events, compute cumulative paused duration, subtract from `elapsed_time`. Same logic as `fetch_activity_points` in `db.py`.

## Client Features (8)

- [x] **Swimming lengths table** — `SwimLengthTable` component with editable strokes/stroke type, multi-select + combine button calling `POST /api/lengths/combine`.
- [x] **Auto-laps tab display** — `AutoLapTable` component fetching from `/api/activities/:id/auto-laps` and displaying computed splits with interpolated elevation, HR, cadence.
- [x] **Running dynamics in Details tab** — Component computing weighted averages of `avgVerticalOscillation`, `avgStanceTime`, `avgStepLength`, `avgVerticalRatio` from lap data.
- [x] **Workout feel SVG icons** — Copy `assets/*.svg` to `public/assets/` and render as `<img>` in the feel radio buttons instead of text labels.
- [x] **SpeedColorLine layer toggle fix** — Wrap the Polyline segments in a `FeatureGroup` so `LayersControl.Overlay` toggle works correctly.
- [x] **Keyboard shortcut 'S' to save** — `useEffect` with keydown listener for 's' key to trigger `handleSave` on Activity Details page.
- [x] **Best lap display** — Compute fastest pace (running) or highest speed (cycling) from laps and display in the Details tab.
- [x] **Multisport per-session tabs** — Render `Tabs` with one tab per session leg, each with scoped points/laps/map/charts.

## Client Polish (3)

- [x] **Report week aggregation** — Fix `periodKey` for Weekly to match Python's `W-SAT` (Sun-Sat weeks) using proper `startOfWeek` Sunday logic.
- [x] **Search sort options** — Add sort controls (distance, duration, ascending/descending) and apply client-side sorting.
- [x] **Responsive sidebar collapse** — Add toggle button, hide sidebar on small screens.

## Infrastructure & Testing (2)

- [x] **docker-compose.yml** — Add PostgreSQL service for local development (`docker compose up` spins up full stack).
- [x] **E2E tests with Playwright** — Config + test files covering: calendar navigation, activity detail view + save, search + filter, report grouping.

  ## Completed During Review/Refinement (2026-06-24)

  ### Critical Fix
  - [x] **Tailwind CSS not generating utilities** — `@tailwindcss/vite` plugin was never installed. Added `@tailwindcss/vite@4.1.8` to
        devDependencies and configured in `vite.config.ts`. All utility classes now generate correctly.

  ### Activity Details Page Restructure
  - [x] **Title row layout** — Combined title input + category dropdown + prev/next nav into one row: title (flex-1, left), category +
        nav (right, justify-between).
  - [x] **Title as heading** — Enlarged to `text-4xl font-bold` for visual prominence.
  - [x] **Summary metrics as horizontal cards** — Changed from `flex` to `grid grid-cols-3` for equal-width metric blocks.
  - [x] **Map + Description side-by-side** — Grid `[7fr_3fr]` at `md` breakpoint. Added `min-h-[500px]` to map container.
  - [x] **Feel/Effort proportions** — Changed grid to `[3fr_7fr]` matching Streamlit's `[0.3, 0.7]`.
  - [x] **Vertical spacing** — `space-y-8` with `w-full` on outer container.

  ### Feel & Effort UX
  - [x] **Immediate UI feedback** — Local `useState` for instant visual updates on feel/effort changes.
  - [x] **SVG sizing fix** — Removed inline `style="width:100%; height:100%"` from all SVGs. Increased img to `w-8 h-8`.

  ### Interval Summary (Feature Parity)
  - [x] **Full clustering algorithm** — Ported `compute_interval_summary` with scaling tolerance clustering.
  - [x] **Category gate** — Only shows when category is "training" AND ≥2 active laps.
  - [x] **Group by toggle** — Auto-selects Distance vs Time by coefficient of variation.
  - [x] **TRACK_DISTANCES constant** — Added to `packages/shared/src/constants.ts`.
  - [x] **Per-set display** — "N×label" with avg time, avg pace/speed, fastest split, avg HR.

  ### Multi-select Intensity Pills
  - [x] **Multi-select filter** — Intensity pills now support toggling multiple selections.

  ### Calendar Navigation Persistence
  - [x] **SessionStorage fallback** — CalendarPage reads `cal_year`/`cal_month` from sessionStorage.

  ***

  ## Known Issues / Future Work
  - [x] **Hardcoded timezone** — `'America/Chicago'` in server SQL. Needs env var.
  - [x] **Elevation API caching** — Cache on Open-Meteo calls per request. Maybe find a better solution because it seems i am getting rate limited or hitting the request limit
  - [x] **useEffect missing deps** — Keyboard shortcut re-registers every render.
  - [x] **defaultValue won't reset on nav** — Needs `key={id}` on page wrapper.
  - [x] **No save error feedback** — Silent failure, edits cleared.
  - [x] **Accessibility gaps** — Missing aria-labels and tab roles.
  - [x] **Sidebar distance/duration adjustment** — Not yet ported from Streamlit.
  - [x] **Perceived effort default value** should not show in the slider if it is null
  - [x] **Get all old comments and notes from streamlit code into here**
  - [x] **Have the graphs/plots match the colors from streamlit** - blue for pace, green for elevation, red for HR, etc.
  - [x] **Feel buttons be equally spaced**
  - [x] **back and next buttons do not work** - they are always disabled for some reason
  - [x] **make the maps load faster** - somehow
  - [x] **the category is not properly being fetched or displayed from the database**
  - [x] **show cumulative distance for auto laps in streamlit app and this one**
  - [x] **being able to select x axis range on graphs and it can filter for all other graphs and the map**
  - [x] **auto laps should have precision to the hundreths place** not just the tenths place. on activity details page
  - [x] **show elapsed time for the acitivty details page**
  - [x] **re render the auto lap markers on the map when the auto lap distance changes**
  - [x] show swim activity dialog in meters and pace is time/100m
  - [x] the search page is not working at all, null pointer error
  - [x] the report page sport selection widget is a bad widget
  - [x] pace y axis does not match the streamlit app logic
  - [x] the logic for interval cards does not match streamlit. for example when switching to time based intervals, cards do not switch to avg distance and farthest distance. also the logic doesn't seem like it's there to auto detect distance or time based intervals. ensure this. this should also have the logic to indicate if the intervals of the same rep duration/distance sped up or slowed down and by how much like the st.metric function can do given my custom logic to determine this. ensure premature rounding is done because the avg pace differs slightly than from streamlit. display 2 decimal places on all the metrics
  - [x] only show the auto lap markers if there is 1 or less laps for the activity
  - [x] Error at home: Something went wrong Cannot read properties of null (reading 'localeCompare') Try again
  - [x] On interval cards, show the pace to the hundreths place
  - [x] fullscreen button for map on the details page.
  - [x] before an activity is searched on the details page, the widgets are in a smaller box and after a search the search box is bigger. make them consistent
  - [x] the activity report should have a selectable time frame that filters the visuals
  - [x] the period column in the acitivity report should show the start date for the week (on sundays)
  - [x] pace per mile should be shown if running is selected and only running in the acitivity report. power should be prioritized for cycling activities, and pace per 100m for swimming. otherwise mph is fine. this should be in the acitivity dialog popup and anywhere else
  - [x] the streamlit lap editor only rounds in the display, but when i click on a cell, it does not round the decimal places. this is helpful for copying information to other laps.
  - [x] it seems like the map shows auto lap markers even when there are lap points present. this should not be the case and it should match the streamlit app, so i should be able to toggle to show auto lap marks or the lap markers defined by the watch.
  - [x] show 2 decimal places in the interval rep cards for the logic that shows how much i slowed down or sped up
  - [x] performance graph for cycling should show power if available on top
  - [x] when adjusting the calendar year, while i am typing it will try and reload and throw an error such as when deleting the 6 from 2026 it tries to load the year 202 and errors out. would be better if it didn't do anything if the year was invalid
  - [x] show start and stop points and lap markers on the map in the acitivty dialog box
  - [x] cumulative dist and time on the lap tab
  - [x] show pace to two decimal places in the lap tables and auto lap table on details page
  - [x] Changes to the time in any column except intensity does not persist in the lap table
  - [x] activity report is not summing manual activities made in garmin connect
  - [x] **Manual/session-less activity export distance** — In `activity-fit.ts`, the fallback SESSION (activities with no session row) seeded `totalDistance` from `totalTimerTime` (a duration). Fixed: fallback distance now sums the recorded lap distances. Verified via encode→decode round-trip (session totalDistance = 500 from laps, not the 300s timer).
  - [x] **Activity search "Select all" button not working** — Toggling "Select all" doesn't persist the selection. `allMatchingIds` is a fresh array reference each render, and the `useEffect([allMatchingIds])` that resets `selectedIds` fires right after the toggle, clearing it. Fixed by resetting on a stable `matchingIdsSignature` (joined id string) instead of the array identity, so the selection only clears when the matching set actually changes by value.
  - [x] **Activity search date field resets while typing the year** — The `type="date"` from/to inputs called `updateParam` on every `onChange`, committing partial/invalid dates to the URL (and resetting `page`), so mid-typing a year (e.g. "202" before "2026") wiped the value. Fixed: from/to inputs now use local state and only commit to the URL when the value is a complete valid date (via `isCommittableDate`), or on blur; invalid intermediate values are ignored.
  - [x] **Allow search with no criteria (browse all)** — `useSearch` always fetches (the server `/api/search` route returns the full activity list ordered by timestamp desc when no text params are given), and the results panel now renders whenever `activities.length > 0` instead of gating on `hasFilters`. Client-side date/sport/category/distance/duration filters and sort apply on top, so browsing the full library and filtering without a text query both work.
  - [x] Allow to click link in the activity comparison page. Show how far behind over time an activity is from another, and ability to view auto laps instead of laps. also allow comparison of more than one activity. also ability to compare activities across the schema of a database. — Compare page now links each (primary-schema) activity to its detail page; a TimeBehindChart plots each activity's running time gap vs the first activity over a shared distance axis; a Laps/Auto-laps toggle with a shared distance control switches the split view; the page supports N activities (up to 8) via `?ids=` (comma-separated); and it can READ activities from additional Postgres schemas in the same DB via schema-qualified ids (`schema:id`), gated by the `DB_COMPARE_SCHEMAS` allowlist. Cross-schema is strictly read-only — all writes stay pinned to `DB_SCHEMA`, and secondary-schema columns render as plain text (no primary-only deep link). Cross-database is out of scope (single connection).
  - [x] show cumulative pace for laps and auto laps, to the right of cumulative distance. it should use cumulative time and cumulative distance
  - [x] ensure act cal home page and report page use adjusted distance column — The report route (`report.ts`) now returns the activity-level `adjusted_distance`/`adjusted_duration` (the user-editable totals already shown on the calendar dialog and details page) instead of raw `session.total_distance`/`total_timer_time`. For multisport activities the adjusted total is split across legs in proportion to each session's share of the raw session totals (falling back to timer-time share, then equal split), so per-sport grouping is preserved and summing the legs reproduces the activity's adjusted total. Single-session activities get the full adjusted value. The calendar home page was already consistent (its dialog reads `activity.distance` = `adjusted_distance`).
  - [x] remove mac keybinds tooltips — Removed the `⌘C`/`⌘V` `<kbd>` hints from the LapTable Copy/Paste-intensity buttons. The Ctrl/Cmd keyboard shortcuts still work; only the Mac-glyph on-screen labels were dropped.
  - [x] category dropdown does not look good in dark mode — Gave the category `<select>` on the Activity Details page and in `ActivityMetadataEditor` an explicit dark background/border/text plus `[color-scheme:dark]` so the native dropdown popup and its `<option>` list render dark instead of the light OS default.

  ### Feature #7 — Global Active-Schema Switcher (builds on Feature #6)
  - [x] **Global Active-Schema Switcher** — A compact free-text field in the app header switches the ENTIRE app to read another dataset's Postgres schema (read-only), building on Feature #6's per-id `schema:id` cross-schema compare reads. State lives in a `ActiveSchemaContext` (persisted per-tab in `sessionStorage` under `cal_schema`, not the URL) and is threaded into every read hook's query key + URL so switching never serves stale cache. All writes stay pinned to the primary schema: mutation UI is disabled while a secondary schema is active, and the server 400s a non-primary `?schema=` on write routes.
    - **No schema-listing endpoint (deliberate, decision 1b).** There is intentionally no `/api/schemas` (or datalist/autocomplete) — the unauthenticated API must not enumerate user/schema names, so the user must already know the schema name to type it. Unknown names simply fail server-side validation.
    - **Compare precedence.** On the compare page the active schema fills in bare `?ids=` numbers (`resolved = explicitSchema ?? activeSchema`), while `schema:id` tokens always pin to their named schema. Detail-page deep links render only when a column's `resolved` schema equals the active schema (link-gating changed from `schema == null` to `resolved === activeSchema` in `ActivityComparePage`, `LapComparison`, and `AutoLapComparison`), so links no longer vanish when no global schema is active and are correctly hidden for columns pinned to a different schema.

    - [x] **Nest intervals**. It needs to be possible to nest intervals in the UI — `RepeatStep.steps` is now `WorkoutStepOrRepeat[]` (recursive, `packages/shared/src/workout-types.ts`). The workout builder's repeat groups have an "Add Nested Repeat" button (new `NestedRepeatEditor` in `StepList.tsx`: count, up/down, duplicate, delete, add step; up to 4 levels). The server validates with a recursive zod schema (max depth 4) and flattens nested repeats recursively into FIT steps (verified: `[w, a, b, repeat(1×2), c, repeat(1×3)]`). Preview, totals, validation, duplicate and the scheduled-workout dialog handle nesting. Drag-and-drop still covers root items and direct children of top-level groups; nesting an existing group is done via the button, not by dragging.
