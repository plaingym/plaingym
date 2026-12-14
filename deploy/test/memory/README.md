<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Memory check

The **Memory** workflow (`.github/workflows/memory.yml`) runs a whole self-hosted deployment and
fails when it uses more memory than the budget, or when anything is killed for memory. It runs on
every integration branch and push to `next` and `main`, nightly, and on demand. It also measures
each push to a task branch whose changes against `next` (or `main` while there is no `next`) touch `apps/server/src/infra/pdf/`,
`areas/waivers/`, `core/rate-limit*` (under `apps/server/src/`), `deploy/`, or the Memory
workflow, so the branch's latest head is measured even when its newest push changed other files.
Other task pushes skip the measurement job. Markdown-only pushes skip the workflow.

After setup and seeding, each run measures one `gym-app auto-update check` beside the running app.
`summary.json` records the CLI's kernel peak RSS in `facts.autoUpdateCheckPeakRssBytes` and the cgroup
sampler's baseline and peak stack process memory in `summary.autoUpdateCheck`. The kernel high-water
measurement captures short CLI peaks between the sampler's 500 ms samples; general budgets stay unchanged.

    node --test deploy/test/memory/budget.test.mjs    # budget arithmetic and failure classification, no Docker
    node --test deploy/test/memory/diagnostics.test.mjs
    node --test deploy/test/memory/heap.test.mjs
    node --test deploy/test/memory/tcp-throughput.test.mjs
    node deploy/test/memory/run.mjs --mode both        # builds committed HEAD, then measures it
    node deploy/test/memory/run.mjs --attribute        # about 20 minutes; see "What the app keeps after a load"
    node --test deploy/test/memory/waiver-budget.test.mjs
    node deploy/test/memory/waiver-budget.mjs baseline/capped branch/capped

The PDF acceptance command takes two capped output directories, baseline first, and reads their
`summary.json` files plus the branch's `state.json`. Make each pair back to back on the same machine:
build `main` with the same allocator defaults as the branch, run its existing workload, then run the
branch's 20-page, 10 MiB uploaded PDF workload with six signed copies. Both runs must succeed and
pass the general capped budgets below. The branch's whole-stack process-memory peak may increase
by at most **100 MB (100,000,000 bytes)** over the baseline. This relative check does not relax any
general ceiling, including the app's 300 MiB PSS warm-idle limit. Both inputs must carry app PSS
evidence; historical RSS summaries cannot be compared with PSS runs. Repeat the pair to check reproducibility;
record requests served and p50/p95 response times alongside memory.

The runtime image sets `MALLOC_MMAP_THRESHOLD_=65536` and `MALLOC_ARENA_MAX=2` for **all app
processes**, including backup subprocesses. The fixed mmap threshold prevents glibc from raising it
after freeing a large allocation and then retaining later large freed buffers in its heap; the arena
limit bounds allocator arenas. The threshold was 131072 until 2026-12-14. File streams read 64 KiB
chunks, just under it, so the forty slow readers put their queued chunks in glibc's first heap, which
grew from about 40 to 100–125 MiB during the load. How much of that it kept afterwards depended on
what else was allocated above the chunks: between runs of the same commit it kept 38 to 121 MiB, which
moved warm-idle app PSS from 227 to 303 MiB and the uncapped peak across its ceiling. In a container
with the shipped Node image, streaming a 10 MiB file the same way to forty paused readers three times,
the heap peaked at 98–102 MiB and kept 72–94 MiB with the old threshold, and at 46–48 MiB, all of it
kept, with 65536 (32768 gave the same). The rest is the test's own small allocations, not the chunks. These defaults affect ordinary traffic as well as PDF work, so both
images in a PDF comparison must use them. The image's start scripts also pass `PLAINGYM_NODE_FLAGS`
(`--max-semi-space-size=4`) to `node`, so the young generation is collected sooner. The container and V8
old-space limits stay unchanged.

`run.mjs` needs Docker with Compose v2.24 or later and cgroup v2. Options: `--mode capped|uncapped|both`, `--capped-runs N` (1–5, default 1),
`--compose ubuntu|nas|both` (default `ubuntu`; the workflow passes `both`, see [The NAS compose](#the-nas-compose)),
`--image TAG` (skip the build; `MEMORY_IMAGE` works too), `--out DIR` (default `deploy/test/memory/out`,
ignored by Git), `--inject-leak` and `--leak-mib N` (1–4096, default 160; used with `--inject-leak`),
`--attribute` (in place of the two runs; `--mode` and `--capped-runs` then do nothing, `--inject-leak` is refused, and so is `--compose` other than `ubuntu`). Exit code 0 means within budget, 2 the budget was exceeded or
something was killed, 1 the harness could not run (never a pass).
If the load or backup fails, the runner still stops sampling, reads Docker's kill/restart facts,
evaluates the samples and writes `summary.json`, including the workload failures and exit code.
OOM, kill or restart evidence makes that run exit 2; without it, a failed workload exits 1.
Before teardown, every run saves `diagnostics.json`: container exit state and restart counts, app,
Postgres, Caddy and sampler logs, bounded Docker events, and the host kernel log since the run began
(requires passwordless `sudo dmesg`, available on the CI runner). Failures also print this evidence,
including diagnostic commands that failed. Container environment variables are never dumped.
Samples also retain `memory.stat` (including kernel socket buffers, anonymous memory and file cache),
with their per-service peaks in the summary. Sampled OOM counters and cgroup peaks survive a later
counter reset after a restart.
The global `/proc/vmstat` OOM-kill counter includes cgroup kills; it does not by itself prove that
the host exhausted its RAM. Kernel messages identify the OOM constraint and affected cgroup, while
Docker's `oom` and `die` events retain the kill and exit code even after a restart clears `OOMKilled`.
On demand, select five capped measurements with the workflow's `capped-runs` input, or pass
`--capped-runs 5`. These are independent measurements, with separate `capped-1` through `capped-5`
artifacts; any failure fails the workflow. They are never retried or replaced with a later pass.
Setup, seed, load and backup failures are workload failures. The budget's phase marks, sampler shutdown,
reading the sampler's files, container inspection and job counts are bookkeeping: with a completed workload and a summary,
a budget violation still exits 2 when bookkeeping fails. Bookkeeping alone exits 1, and so does
the thin evidence it can leave behind (too few samples, a sampling gap or an empty idle window).
`summary.json` is written before cleanup and again after it. Cleanup failures are logged and
saved in its `cleanupFailures`; the workload's result and violations are kept. They raise a passing run's exit code to 1 and keep
an existing 1 or 2. Both modes still run. Failure to remove a built image warns after
the summaries have been saved and preserves the check's exit code.

## What runs

The shipped `deploy/compose.yaml` (Caddy, app, PostgreSQL with the tuned settings, hardening and memory
limits installs get), laid over by `compose.memory.yaml`: no published port, CPU caps on every service
(app 1, Postgres 1, Caddy 0.5) and an S3-compatible stand-in (versitygw) as the backup bucket. Nothing
about the stack under test changes, except that the capped run also lays `compose.heap.yaml` over it:
the app's server preloads `heap-probe.mjs`, mounted from this directory, with the shipped image, limits
and Node flags. The uncapped run has no probe.

The shipped Caddy service bounds TCP send and receive-buffer autotuning to 512 KiB
per connection (`net.ipv4.tcp_wmem=4096 16384 524288` and
`net.ipv4.tcp_rmem=4096 131072 524288`), including the demo overlay.
Without it, the forty paused document readers could charge about 127 MiB of
kernel socket queues to Caddy's 128 MiB cgroup and kill the proxy while its RSS
stayed near 57 MiB. Limiting only sends still failed four of five capped runs;
the proxy also receives upstream data while a downstream reader pauses. The
runner verifies both live namespaced settings. The sampler records aggregate
upstream/downstream TCP payload queue lengths, without addresses, alongside
charged socket memory to distinguish the proxy legs. The workflow
also runs `tcp-throughput.mjs` in separate disposable containers with the shipped
Caddy image, memory cap and sysctls, using 50 ms of delay in each direction. It
logs the rate for each of three 32 MiB download attempts. The fastest completed
download must sustain at least 3 MB/s at 100 ms RTT. These containers are
CPU-capped, lower priority, limited to 180 seconds and removed afterwards.
The forty-reader workload and leak canary are unchanged.

1. **Setup** through the API: owner, gym, packs, and encrypted backups to the stand-in bucket.
2. **Seed**: 100 households with 300 members, an uploaded 20-page, 10 MiB waiver PDF and six signatures; a 115 MB
   table, read into `shared_buffers` with `pg_prewarm`, so PostgreSQL is warm and larger than its buffers.
3. **Load for 45 seconds**: 20 concurrent workers over list, health and page routes; six signed
   copies rendered and merged at once, twice, then downloaded through their signed URLs; forty slow readers (each
   stops for three seconds after its first chunk) opening the 10 MiB template document at once from one address,
   which the app streams rather than holding a copy per reader; an encrypted `maintenance.mjs snapshot` (the app's `age`
   encryption and `pg_dump`) started five seconds in; the in-process job worker runs throughout.
4. **Settle** for 12 seconds, to measure warm idle. The capped run then waits 30 seconds more, only to
   read the server's memory figures again; no ceiling or sampler coverage check covers that wait, but an
   out-of-memory kill in it still fails the run.

`waiver-pdf.mjs` creates the deterministic input with no PDF dependencies in the load container.
More than 99% of its bytes are an uncompressed image referenced by the original pages; merging
must retain that resource. The seed checks the server's page count, size and SHA-256, and load
fails if a downloaded signed copy has lost the resource. The server PDF tests independently
parse the fixture and merged copy and check their page counts and text. The fixture is synthetic;
hostile validation fixtures are never opened in a browser.

The load generator and sampler run in containers of their own (CPU-capped, `nice`, with `timeout`),
and the run is removed afterwards: containers, volumes, network and the image it built.
SIGINT (Ctrl+C) and SIGTERM stop active commands and run the same cleanup, including the named
load containers. Interrupted runs exit 130 or 143 respectively. An image supplied with `--image`
is kept; only an image built by the runner is removed.
On POSIX, cleanup commands run in a detached process group, so a second Ctrl+C cannot interrupt
their Docker clients. Cleanup commands have a 120-second timeout that kills the whole
process group; their pipe draining after client exit is bounded too. After removal, `docker ps`
checks for remaining sampler and loader containers, for up to 10 seconds while a removal already
in progress finishes. An unterminated final sample line is dropped; malformed complete lines
still fail parsing.

## The NAS compose

`--compose nas` runs the same workload, overlays and budget against `deploy/compose.nas.yaml` (the
one-file Compose install) instead; `--compose both` runs every selected mode for each file, and the
workflow passes `both`. Its init makes the bootstrap secrets, and the runner reads the setup token
back with `gym-app setup-link`. The runner starts the measured services (with the init they wait
for), the bucket and the file's `setup-link` service, not its `updater`, which would update the
project folder, here this checkout's `deploy/`; its image line gets a placeholder that is never
pulled. The `setup-link` one-shot prints the setup link once the gym's address reaches the install,
which `gym.localhost` never does here, so it waits for the whole run, healthy by its own health
check. It isn't part of the budget's stack: at the end the runner checks that it is still waiting
and logs its cgroup's peak (`setup-link (waiting)`, and `facts.setupLink` in `summary.json`), the
memory a NAS carries beside the stack until its address reaches the install: 64.2 MiB in the
capped run and 64.3 MiB in the uncapped one (Memory run `48766189195`), against its 256 MiB
limit. That
file's Caddy has no TCP buffer sysctls, because some NAS kernels refuse them in a container, so the runner checks that its live `tcp_wmem` and `tcp_rmem` are not the
bounds above and logs them: the kernel's own, since `deploy/release/nas-assets.test.mjs` keeps
the file's Caddy free of `sysctls`. Without the bounds, the forty paused readers' socket queues are
charged to Caddy's cgroup with nothing but its container limit to stop them, so the NAS compose gives
Caddy **384 MiB** (`CADDY_MEMORY_LIMIT`) instead of 128, and its capped run is held to that limit
(`budget.nasLimits`); the process ceilings are the same as for `compose.yaml`.

The limit comes from the uncapped NAS run, where nothing bounds the queues. On the CI runner
(kernel maxima `4096 16384 4194304` and `4096 131072 33554432`), Memory run `48694345453` measured
Caddy at **306.8 MiB cgroup peak, 279.2 MiB of it socket memory**, with 65.0 MiB RSS; 384 MiB is
about 25% above that. Under a trial 256 MiB limit the capped run peaked at 224.4 MiB (186.8 MiB
socket) without an OOM event: the kernel shrinks a cgroup's socket buffers as it nears its limit, but
the check doesn't rely on that. With the sysctls, `compose.yaml`'s Caddy peaked at 63.1 MiB (37.7 MiB
socket) in the same run. The runner's receive maximum is above Linux's default of 6 MiB, so a host
that keeps the kernel defaults should need less for the same traffic; a host tuned higher may need
more.

## What is measured

`sampler.mjs` runs in a privileged container sharing the host's process and cgroup namespaces (so it
reads the same files on a CI runner and on Docker Desktop). Every 500 ms, for each service:

* cgroup `memory.current`, `memory.peak`, `memory.max`, `memory.swap.current` and `memory.events`
  (`oom`, `oom_kill`);
* both **RSS** and **PSS** of every service's processes. The budget uses **app PSS**, **Postgres PSS**
  and **Caddy RSS**. PSS divides shared pages among their users, so two Node processes do not each
  count the same program pages in full, and Postgres does not count its shared buffers per backend.
  The app includes every process in its cgroup: the server, backup maintenance process, `pg_dump`,
  and any other helper. The stack is their simultaneous sum, not the sum of independent peaks;
* per-process PID, fixed role, RSS, PSS, anonymous/file/shared-memory PSS (when available), and
  private/shared clean/dirty mappings from `smaps_rollup`. Arguments and environment are never retained.
  Each service's summary records the process split at its PSS peak and per-role peak/warm-idle PSS.
  Anonymous PSS includes V8 heap and native allocations; it cannot distinguish them or prove retained
  JavaScript objects. File PSS describes resident mappings, not the cgroup's reclaimable page cache.

In the capped run the server also reads its own figures once a second: V8's used, total and physical
heap, external and array buffer memory, V8's own `malloc`ed memory, and from `smaps` where the
anonymous memory sits (glibc's first heap, its other arenas, executable code, other mappings, pages
freed lazily). They are numbers only, with no heap snapshot, port or inspector. The run prints them
beside the sampler's anonymous PSS before the load, just after it, 12 seconds later and after the
longer wait, and keeps them as `heap` in `summary.json` and in `heap.jsonl`. They are diagnostics:
missing figures are logged and change no result. Reading `smaps` costs the server roughly 1 MiB of
short-lived heap a second. Four probed capped runs peaked at 342–358 MiB app PSS with 214–228 at warm
idle, inside the 307–360 and 210–259 of 36 runs without the probe, but the heap's slow climb during
the longer wait is partly the probe's own.

It also records the host's OOM kill counter. After the run Docker's own `OOMKilled` and restart count
for each container are read, plus the job table's status counts.
Phase marks normally come from the sampler container, on the same clock as its samples.
If a mark or the marks file is missing, the runner uses its host-clock fallback for that mark.
`summary.json` records `clock.samples`, the clock for each entry in `clock.marks`, and a note
that host and container clocks can differ on Docker Desktop.

Two runs per Compose file: **capped** (the shipped limits: 512 MiB app, 384 MiB Postgres, 128 MiB Caddy
(384 MiB in the NAS compose), V8 old space 256 MiB) and **uncapped** (no limits and no heap flag, as on a big host). The capped run is held to the
budget. The uncapped run is held to its own measured ceilings (table below), and comparing it with the
capped run shows whether the limits are doing the work of keeping the stack small.

## The budget

`budget.mjs` is the one place the figures live; `budget.test.mjs` checks the arithmetic against
synthetic runs (a healthy run, a leak, an out-of-memory kill, a missing sampler). A run fails when:

* any cgroup records an `oom` or `oom_kill`, the host kills a process, or a container is OOM killed or restarted;
* the capped limits or the V8 heap flag differ from the shipped ones;
* process memory exceeds a ceiling (table below);
* the sampler's coverage is below 90%, it has a gap over 3 seconds, or it recorded under 60 samples,
  or the fresh-idle or warm-idle window has no samples. A run the sampler missed proves nothing.

App and stack ceilings have about 20% headroom over the largest measurements from the 2026-11-16 CI baseline
(Memory run `43950693475`, commit `f1e7cf6483368a4ee34434cc01dd2d9b2d37b15f`),
recalculated from its raw PSS samples, and two branch runs (`43973208220` and `43974595913`).
The ranges below cover those three runs. Postgres and Caddy retain their existing ceilings:

| MiB | Measured | Capped ceiling | Uncapped measured | Uncapped ceiling |
| :--- | :--- | :--- | :--- | :--- |
| App PSS, peak | 314.4–369.3 | 450 | 481.9–511.2 | 620 |
| App PSS, warm idle | 227.1–244.3 | 300 | - | - |
| Postgres PSS, peak | 206.3–228.8 | 250 | 207.1–210.0 | 250 |
| Caddy RSS, peak | 60.8–64.0 | 70 | 62.5–64.2 | 70 |
| Stack (app PSS + Postgres PSS + Caddy RSS), warm idle | 478.1–499.6 | 600 | - | - |
| Stack (same metrics), peak | 571.4–620.2 | 750 | 736.6–758.4 | 930 |

App RSS peaks ranged from 363.6 to 423.3 MiB capped and 522.1 to 565.0 MiB uncapped; those diagnostic values
are not the app budget. The app's capped PSS headroom is 80.7 MiB at peak and 55.7 MiB at warm idle.
The larger branch peak overlapped the server (280.2 MiB PSS) with maintenance (88.4 MiB PSS) and
a 0.7 MiB helper. The maintenance process's independent peak was 91.5 MiB; `pg_dump` peaked at
13.7 MiB in a different sample. Warm-idle server memory was 164.8 MiB anonymous PSS plus 60.0 MiB
file PSS; anonymous residency was 35.3 MiB above its pre-load value (explained below). No application
optimization was made for this calibration.
These are whole-stack CI measurements on a larger host, not a new whole-host 1 GB proof.

Process budgets exclude reclaimable page cache and kernel memory. The sampler separately records
cgroup memory and OOM counters because the hard container limit also charges those allocations.
A ceiling catches a regression or a leak larger than its headroom; smaller drift is for the nightly records to show.
Raise a ceiling only with a new measurement, and update the Resource Budget in the deployment notes with it.

## What the app keeps after a load

The extra anonymous memory after a load is mostly heap pages V8 has not handed back, not a leak. In a
capped CI run on 2026-12-06 the server held 146 MiB before the first of five mixed loads and 160, 195,
199, 197 and 198 MiB after each, with 42 seconds of rest: a second load added about 35 MiB, and the
third to fifth added nothing. A last-resort V8 collection then brought it to 153 MiB; what stayed above
the start is warm-up (compiled code and live objects). Traffic grows V8's heap from about 67 to 105 MiB.
Its memory reducer, which starts 8 seconds after the app goes quiet, shrinks the heap again, but freed
pages can stay resident outside V8's own figures (about 30 MiB after the later loads) until such a
collection. External memory (42 MiB) and array buffers (3 MiB) returned to where they were, and no
pages were freed lazily. So the warm-idle figure depends much on whether V8 has released yet.

Run apart, **API traffic** is what leaves it (144 MiB before, 199 after three loads, 154 after the
collection). **PDFs** leave little (139, 160, 146). The **backup** runs in its own process and leaves
nothing in the server. The **slow document readers** raise glibc's heap from 34 to about 100 MiB while
they run; it usually returns when V8 collects the buffers, but one run kept 37 MiB of it, without
adding more on a second load. Uncapped, the server held about 400 MiB just after the load and 180 MiB
11 seconds later (160 before). The app forces no collection of its own: the shipped heap limit
bounds the figure.

`--attribute` repeats this: capped runs of the mixed load five times, the API traffic three times, and
the PDFs, document readers and backup twice each, every load followed by 42 seconds of rest and the
last by the collection. It judges each run against the same budget.

## Proving it can fail

`--inject-leak` starts a process in the app's cgroup that touches 160 MiB during the load. The
workflow's `canary` job (nightly and on demand) runs it and passes only if the run exits 2.
To exercise an actual kill under the shipped 512 MiB app limit, use
`--mode capped --inject-leak --leak-mib 768`. The summary retains the OOM or restart evidence
even when the kill breaks the traffic or backup.

## Real 1 GB machine

CI runs on a larger machine, so it measures the budget, not the 1 GB behavior. The 1 GB proof runs
the installer on a real 1 GB guest with 1 GiB swap and samples the same cgroup counters
(`e2e/vm/README.md`, "Remote memory acceptance"). That run waits on real servers and is started by
the maintainer.
