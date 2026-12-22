<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Reports

`/admin/reports` registers through `credentials.read`, which every staff role
holds. Owners and admins see attendance, coaching, member activity, revenue and
credentials; coaches see attendance, coaching and credentials. Staff assigned
both coach and front desk roles also see member activity (`reports.read` plus
`billing.read`); revenue requires `reports.revenue`. Front desk alone, without
`reports.read`, sees only the credentials tab, which the page opens on, with no
month range. Member-only sessions cannot open the page. The server enforces access on each
report route independently. The page requests only the selected report, with
gym, user, range and granularity in its query key and cancellation on navigation.
Queries stay fresh for one minute, so switching tabs reuses recent answers. The
attendance breakdown, filter and granularity survive tab switches; applying a
range, changing granularity or changing the breakdown resets the filter to the
total.
A refreshed answer that no longer contains the selected program or class tag
also resets it, using the same selection for the control, table, chart and CSV.

Attendance breaks down by **Program** (the default) or **Class tag** (**Break
down by**), from the one answer, without another request. The second control
filters to one program or tag, including **No program** or **No tag**, so its
visits can be read over time; its total choice is All programs or All class
tags. The table, chart and CSV follow both controls.

Under the attendance report, **When the gym is busy** (`BusyHoursReport`) draws
the applied range's check-ins by weekday and hour in the gym's time zone, from
its own request. It counts every check-in, whatever the breakdown and filter, so
its total is the report's check-in total for the range. The shared heatmap
(`components/heatmap.tsx`) has a column per hour, from the first to the last with
a check-in and at least twelve, and a row per weekday from the day the gym's week
starts on. A cell's words, the table under the grid and the CSV file give the
total and the average per week: the total divided by how many times that weekday
has come round up to today, from the range's start or, if later, the gym's first
check-in with a time. Imported check-ins with a date and no time are in the total and not in
the grid, table or file, and a line under the total says how many; when the range
has no others, the total and that line stand alone. A phone draws more than
fourteen hours as two halves. A range without check-ins leaves the section out,
and its own failure leaves the report above it in place.

The **Credentials** tab, last (`credentials.tsx`), is a standing on the gym's
current day, so the month range form and its shown-range line are hidden while
it is selected. Its filters (credential, holders, state, **Expiring within**
days, sort and order) apply together with **Apply filters** and survive tab
switches; a days value outside 1 to 365 is refused without a request. The table
has Name, Holder, Credential, State, Expires and Number; a restricted
credential, shown only to owners and admins, is marked **(restricted)** on
screen and left out of the CSV file (`DataTable`'s `csv` table), which keeps
expiry dates as `YYYY-MM-DD`. A link such as
`/admin/reports?report=credentials&state=expired` (the dashboard tile's) opens
this tab with those filters (`state`, `holder`, `type`, `days`); unknown values
are ignored. No types, no matching rows, and a type that isn't available each
have their own message.

The **Coaching** tab, after Attendance, shows the classes each coach taught per
month and how many were covers, with the same month range. Owners and admins get
a table with a row per month and coach (Month, Coach, Classes taught, Covers) and
a bar chart of each month's classes taught. A coach sees only their own counts
under **Classes you taught** (Month, Classes taught, Covers); a login without a
staff profile is told to ask an owner to add one in Staff. The Month column keeps
`YYYY-MM` in the CSV and shows a readable month label on screen.

The default range is twelve inclusive months through the gym's current month.
Month ranges, table dates and chart labels use readable calendar labels without
shifting dates into the browser's timezone. A table of months (attendance by
month, member activity and revenue) names each period in one **Month** column; a
table of weeks shows its **Start date** and **Before date**: each period includes
its start date and stops before its Before date. An empty answer, or an attendance, coaching or
member selection whose counts are all zero, shows an empty state instead of the
chart and table, suggesting another range (or, on attendance filtered to one
program or tag, another filter).
Each report's counting rules sit in a closed **How this report counts** disclosure.
Apply a range of at most 24 months; a refused range names the `YYYY-MM` format for
browsers that show the month fields as text boxes. Attendance supports month or week,
chosen beside its breakdown and filter; the period and breakdown selects stay in place
while another period loads or fails. Zero-activity periods stay in filtered tables
that have other activity; unique members must not be added across program
or tag rows, and neither must a visit's check-ins, which count under each of its
programs and tags. Boundary periods retain the
API's partial marker, including alongside In progress or Upcoming. Current periods
show In progress from the server clock's `inProgress` snapshot; later buckets
in that same answer show Upcoming. Labels use only the snapshot, so browser
clock differences and time spent viewing an answer cannot change its statuses.

Small SVG bar and line charts have descriptions, legends and their data tables
immediately below. A chart is as tall on a wide card as on a narrow one and
spreads its periods across the card's width (`chart.tsx`). Every report table follows one pattern (`table.tsx`): the
first column (the period) stays pinned while the other columns scroll inside a
labelled, keyboard-focusable box, never the page. While the table is wider than
its box, a hint above it says to scroll sideways (and describes the box) and a
shade marks the right edge until the last column is in view. Headings wrap and
cells are compact, so beside the admin navigation at 1280 px a table fits unless
its names or amounts are unusually long; on phones and tablets the wide ones scroll. A table longer than 24 rows pages
(**Previous rows**, **Next rows**, with the rows shown), breaking only between
periods, so a month's coaches or a week's programs stay together; a period
longer than a page gets its own page, and new data starts again on the first
page. The CSV always holds every row. Revenue has one section per currency, with separate tax rows and a
total including tax; it never adds currencies together. **Lost disputes** is its own column beside
**Refunds**, and **Net** is payments less both. The table and the chart
show amounts as money in the page's display locale (`@plaingym/shared/money`);
the CSV file keeps them as plain decimals alongside currency codes.

`views.tsx` memoizes tables, program or tag choices and chart series by report data,
breakdown and selection. `DataTable` renders those columns and rows and
passes the same object to `csv.ts` for browser downloads, except that a monthly
table's screen form (`monthlyTable` in `data.ts`) has the Month column in place of
the two dates the file keeps. Date columns format calendar labels only in the view. Count columns and count
charts group digits in the page's display locale on screen, and the table writes
the churn percentage in that locale;
the table model retains ISO dates, plain numeric strings, plain decimal amounts and
churn as a dot decimal percentage (`30.00%`) for CSV downloads, whatever the page's locale. Headers and labels are in the
page's language.
Monthly charts label each bucket with its month and year; weekly charts use dates. Text columns retain their existing representation.
CSV includes a UTF-8 BOM, quoted fields, CRLF records, ISO calendar dates and formula-prefix neutralization
except for plain numbers matching `^-?\d+(\.\d+)?$`, which stay numeric, including
negative discounts, refunds and nets. Every other cell starting with `-`, `=`,
`+`, `@`, tab or carriage return gets a leading apostrophe. Filenames contain report, month range and,
where applicable, currency or attendance granularity (with `-tags` for the class
tag breakdown). No CSV or chart dependency
or additional API route is used.

`api.test.ts`, `csv.test.ts` and `page.test.tsx` cover transport, roles, range
validation, report states, filtering, keyboard navigation and rendered-table/CSV
parity. After installing the `e2e/` dependencies and pinned Playwright Chromium
(`pnpm --dir e2e install --frozen-lockfile`, then
`pnpm --dir e2e exec playwright install chromium`; a worktree's `pnpm install`
leaves them out, and without them the script says so and exits 1),
run `node apps/web/src/features/reports/mobile-check.mjs` for standalone browser
checks at 360, 768 and 1280 px, inside the admin shell's widths. It uses `E2E_LOOPBACK`, mocks API answers, checks axe,
page overflow, the scroll hint on every table wider than its box with its last column reachable beside
the pinned first one (and no table wider than its box at 1280 px), 44 px controls and a real CSV download, and saves screenshots in
`coverage/reports/`. It closes its browser and preview server when finished.
The End-to-end workflow runs it.
