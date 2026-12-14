# MPR clean-up and guards: design (Approach A)

Date: 2026-12-14. Status: awaiting the user's approval.

## Why

The 15 Oct – 8 Dec audit (read-only, server figures) found MPR days that look reconciled but still carry open items. It found 150 submitted outlet-days:

| | Count |
|---|---|
| Clean | 93 |
| Sales still open | 46 |
| Bank Unexpected left | 11 |

By outlet:
- **BAGT:** clean.
- **BLRT:** 960 open sales.
- **PUNT:** 361 open sales and ₹6.3L of unexplained bank money.

The matcher is now mostly sound. Since staging (late Nov) and the waiting room (7 Dec), a payment that arrives early waits, and a sale whose bank file is late is retried every run. What's left is:

1. leftovers from before those changes
2. missing or wrong inputs
3. a few rule gaps and screens that hide problems

The user wants all of it cleared, and wants it not to come back.

## Goals

1. **Stranded pairs settle.** A sale and its bank payment that were read apart now meet. Examples:
   - BLRT 4 Nov (417 sales)
   - PUNT 18 Nov (229)
   - PUNT 27 Nov's 959 bank payments (₹19L), once that day is redone
2. **Every staged bank payment has a date** unless the bank file itself has none. Today 204 of 554 staged HDFC card payments have no date.
3. **A payment's outlet comes from the current terminal map,** so adding a terminal fixes rows already staged.
4. **An unknown terminal is visible straight away.** It is not silently held until every outlet's day is in.
5. **Wrong or empty POS uploads are refused at upload.** Example: PUNT 27 Nov, an empty Payment Report plus a 21–22 Nov ZIP.
6. **An admin can reopen a sealed day** with a written reason, logged. There is no more one-off script.
7. **Missing inputs show up within 2 days on screen:**
   - a bank feed going quiet (AMEX since 1 Dec)
   - POS days not submitted, with how many bank payments each one holds
8. **A GM's day page shows its own outlet's Unexpected payments,** and the combined view is labelled "All outlets".
9. **No MPR read is limited to the newest 200 runs,** and Open MPR Items works again.

## Non-goals

- Rebuilding MPR as a single continuously matched ledger (Approach C).
- Moving the terminal map out of code into a settings screen. It changes a few times a year, and a one-line change plus the pipeline deploy takes minutes.
- Automatic resolution of genuinely small items. These are left for admins to resolve with the existing Resolve action:
  - Static UPI payments of ₹50–₹100 with no POS order
  - the mid-October duplicate RRNs
- Matching BLRT's HDFC card sales that carry invoice numbers instead of RRNs. That waits until the team gets BLRT's HDFC card report.
- Email alerts. The on-screen board comes first; email can be added later.
- Reading the outlet from Pinelabs' Store Name. A shortcut note already marks it in `mprStaging.ts`.

## Anti-goals (a failure even if it "works")

- **Turning old settled payments into new Unexpected ones.** Re-reading old files must never re-list a payment that already settled.
- **Listing one bank payment twice.**
- **The page working out a figure.** Every new count comes from the server (standing rule; CI step "Page works out no figures").
- **GMs getting around the sealed-day lock.** Only an admin can lift it, for one outlet-day, with a reason.
- **Any production write without the user's explicit OK.** This covers:
  - S3 requeue
  - staged-row deletes
  - the PUNT 27 Nov redo
  - DDL

## Constraints

- **Deploys:** pushing to `main` deploys, and needs the user's go-ahead for that deploy.
  - The pipeline does not run migrations. Any DDL is applied by the user in production before the push.
- **Tests:** every fix ships a regression test named after its incident (see "Tests" below).
- **Read-only checks:** read-only scripts against production with SMTP and IMAP env blanked. Never read `.env` directly.
- **Rehearsal:** rehearse ingest changes on real files with the local scratch Postgres and fake S3 recipe before touching production.
- **Mail-fetch Lambda:** it has no database access. The terminal map is read only by the ingest (`mprStaging.ts`) and by API routes.
- **Response size:** Lambda responses are capped at 6 MB.

## Approaches considered

- **A. Repair, guards, visibility.** Re-read old bank files, redo PUNT 27 Nov, close each gap with a rule plus a test, and add screens for missing inputs. **The user picked this on 14 Dec.**
- **B. Repair only.** Fast, but the next empty upload, new terminal or quiet feed brings the mess back unnoticed.
- **C. Rebuild as one transaction ledger.** Cleanest long-term, but weeks of work and a full migration, to fix problems that mostly aren't caused by the current design.

## How MPR works today (what this design relies on)

- **Bank files** land in `mpr-inbound/pending/`. Each ingest run (daily at about 12:25 IST, or by hand from the `mpr-ingest` Lambda's Test button) stages their rows in `recon.mpr_stage_<bank>`, then moves the file to `processed/`. All processed files are kept.
- **A run matches** all staged rows against `listPendingMpr()`: submitted POS sessions not yet flagged `mprIncludedInSessionId`.
  - A session is flagged only when none of its rows is still waiting for a bank file. So a sale with no bank payment *yet* is retried every run.
- **A staged row** ends a run in one of four states:
  - **consumed:** it matched, and leaves staging
  - **emitted:** listed as Unexpected
  - **reported:** listed on an earlier run, and still staged
  - **waiting:** its POS days (its date and the day before, for its outlet, or every outlet if it has none) aren't all submitted
- **Before 7 Dec** (commit 5b72c57), an emitted row was deleted from staging. **Before staging started for a bank,** an unmatched row was listed once and its file moved on. Either way, a POS day submitted or redone later can never meet those rows. This is the stranding.
- **Recognising already-handled rows.** When a file is re-read:
  - Rows already settled are skipped if their RRN is in `loadRecentSettledKeys`. That only covers the last **30** days of accumulators (`RECENT_SETTLED_LOOKBACK_DAYS`).
  - Rows already reported are held and not listed twice, through `recon.mpr_bank_open` (backfilled on 3–4 Dec: 3,400 open, 6,132 settled).
- **Outlet:** fixed at staging from `TERMINAL_OUTLETS` in `mailFetchLedger.ts`.
- **Day view and settled lookup:** both read the newest 200 runs (`RECENT_RUNS`, `postgresMprSessionStore.ts`). 66 runs exist today.

## What each finding needs

| Finding (evidence) | Cause | Fixed by |
|---|---|---|
| BLRT 4 Nov 417 and PUNT 18 Nov 229 sales open, while their bank payments sit as Unexpected | bank files read 17 Nov, before staging; POS day submitted 29 Nov | Deploy 1 (#4), then Repair 1 |
| PUNT 27/28 Nov: 959 bank payments Unexpected (₹19L) | submitted empty (0-row Payment Report, ZIP for 21–22 Nov). Its Kotak (320) and HDFC UPI (382) payments were reported before 7 Dec, so they are **no longer staged** | Repair 1 re-stages them, Deploy 2 allows the redo, Repair 2 redoes it |
| 204 HDFC card payments undated (PUNT 43156170/1 and 73879; raw date is a number like `46092`) | the app writes the PDF→CSV with `03-11-26`. The spreadsheet library reads it back as US month-first, so days 1–12 become a date serial (`03-11-26` → 11 Mar 2026), which `normDate` returns as null | Deploy 1 (#1), then Repair 1 for those files |
| 77 PUNT card payments with no outlet | staged before 43156170 was mapped; the outlet is fixed at staging | Deploy 1 (#2) |
| 1,898 Kotak payments with no outlet, mostly terminal 0276480 (1,868 on 4–5 Dec); HDFC UPI HNB399 (₹1 test, report says "TOIT BREWPUB PUNE 2"); HDFC card 73879 ("Corporate Email MPR") | unmapped terminals wait on every outlet. Note: 0276480's two days are exactly BAGT 4–5 Dec, which aren't submitted yet | Deploy 1 (#2, #3) |
| 6,376 staged payments waiting | 13 POS days not submitted: BAGT 4–8 Dec; BLRT 22, 23, 24, 27 Nov; PUNT 31 Oct, 7–8 Dec | Team. Deploy 3 makes it visible |
| Every December day AMEX 0/N | no AMEX export since 1 Dec | Team. Deploy 3 makes it visible |
| GM sees "reconciled" while the all-outlets view shows thousands open | GM day page drops bank-side rows | Deploy 3 |
| After-midnight payments land on the next day's page | bank rows filed by calendar date (`bankBusinessDate`), not the 05:00 IST business day | Deploy 3 |
| Open MPR Items off; old days will lose data at 200 runs | reads whole runs / newest 200 runs | Deploy 4 |

## The work, in order

Each deploy is one push to `main`, with the user's go-ahead. Each repair is a production write, with the user's go-ahead, rehearsed on the scratch database first, with before and after counts from a read-only script.

### Deploy 1: correctness the repair depends on

1. **HDFC card dates.** Read the app's own `hdfccard_*.csv` with cells as text, so `03-11-26` stays a string and `normDate` reads it as 3 Nov 2026. The fix belongs where the CSV is read; check whether other CSV-based adapters are hit the same way.
2. **Outlet from the current map, at match time.**
   - When staged rows are loaded for a run, set each row's outlet from `outletOfTerminal(bank, terminal)`, not the stored column. This affects waiting, the outlet on emitted Unexpected rows, and `mpr_bank_open.outlet`.
   - The stored column may be refreshed in the same pass.
3. **Terminal map and unknown terminals.**
   - Add `hdfc_upi|HNB399 → PUNT`.
   - A row from a terminal-based bank (Kotak, HDFC UPI, HDFC card) whose terminal is **not** in the map:
     - is listed straight away under "Unknown terminal ⟨id⟩", instead of waiting on every outlet;
     - stays staged like any reported row, so if the terminal is mapped later, or its POS day arrives, it still matches.
   - AMEX and Pinelabs rows, which never carry a terminal, keep waiting on every outlet.
4. **Re-reading recognises everything already handled.** For the repair, the settled check must cover all history, not 30 days. Without this, re-read October rows would come back as new Unexpected.
   - **The 30-day accumulators aren't enough even if extended.** They record the *sale's* RRN, so a Static UPI match by amount and time, or an HDFC card match by approval code (POS RRN like `000000000245`), would still not be recognised.
   - **What was built instead:** `MprSessionStore.matchedBankKeys()`, the bank-side key of every bank row any stored run matched (settled, amount mismatch, Static UPI settled/mismatch/partial, AMEX). It is defined once in `settledKeysOf()`.
   - **Where it's used:** the ingest's already-reconciled check, and the day view's settled list (no more 200-run cap there).
   - **Cost:** production read-only check gave 101,854 keys in about 6 s over 66 runs.
   - Deploy 4 may move it to a table.

**Done (commits af67b20, 873ede4, 0364532, not yet pushed).** Read-only preview of the first run after deploy:
- 16 staged card rows swept as already matched;
- 78 staged rows get an outlet;
- Kotak 0276480's 1,898 payments listed as Unexpected on 4, 5 and 12 Dec. The terminal is still in use.

### Repair 1: re-read old bank files (production, needs the user's OK)

1. **Rehearse** on the scratch database with copies of the real files. Record expected counts per outlet-day:
   - settled
   - held
   - newly listed. Newly listed should be near zero apart from genuinely unknown rows.
2. **Delete every staged HDFC card row and re-read every `hdfccard_*` file.** Not just the 204 undated rows: a row whose *settlement* day was 1–12 also had its settlement date lost, and that date is part of the row's identity, so the re-read copy would sit beside it as a twin.
   - Card rows already reported carry the old identity in `mpr_bank_open`. Close those old identities (state `settled`) once their re-read copy is staged, so the strip doesn't count them twice.
3. **Requeue** with `apps/api/requeue-processed-files.mjs` (dry run, then `--apply`), in batches of a few file-days per ingest run. This covers every processed bank file dated from the MPR start date to 7 Dec, all banks, plus all `hdfccard_*` files.
4. **After each batch,** run the read-only status script and compare against the rehearsal.

Expected result:
- BLRT 4 Nov and PUNT 18 Nov settle, apart from sales with no bank payment.
- PUNT 27/28 Nov's Kotak and HDFC UPI payments are staged again, waiting for the redo.

### Deploy 2: POS upload guards and reopening a sealed day

1. **Empty Payment Report.**
   - Upload is refused when the Payment Report has 0 payment rows, unless a new "Closed / no sales" tick is set. The tick is stored on the session; the 2 Oct dry-day submissions are the legitimate case.
   - The check runs on the server, after `runReconciliation` and before anything is stored (`routes/sessions.ts`).
2. **ZIP for the wrong day.** Upload is refused when every ZIP row is outside the business window. The message names the dates the ZIP actually covers ("this ZIP is for 21–22 Nov").
3. **Reopening a sealed day.**
   - `assertNotLockedByNextDay` gains one way through: an admin-approved reopen for that outlet-day, with a written reason, recorded in the action log. Reuse `approval_requests` if it can carry the reason and kind; otherwise the builder proposes the smallest DDL.
   - GMs still can't lift it.
   - Update the file's header comment, which currently says no approval can unlock it.

### Repair 2: redo PUNT 27 Nov (production, needs the user's OK)

1. **Before the redo,** list what the current 27 Nov session holds that a resubmission would replace (justification entries, Bills on Hold, advances, TDS) and show it to the user.
2. **An admin approves the reopen.** The PUNT GM (or an admin) uploads the right Payment Report and ZIP.
3. **The next ingest run matches** the new session against the payments re-staged in Repair 1.
4. **Verify** with the status script: PUNT 27/28 Nov Unexpected falls to genuine leftovers.

### Deploy 3: see problems early

1. **Bank feeds board** (admin MPR page, with a red badge in the MPR header when anything is late).
   - **Data:** read the mail-fetch ledger (`ledgerReport`: newest file date per bank and terminal, and missing daily files). The API Lambda has S3 access; no new storage is needed.
   - **When it goes red:**
     - a daily terminal is missing a day that has ended;
     - a non-daily bank has had no file for more than 3 days (AMEX; the PUNT HDFC card MIDs if they turn out not to be daily).
   - **Unknown terminals** are listed here with counts.
2. **"Held for POS days" list.** For each unsubmitted outlet-day: how many bank payments it holds, and the total.
   - Computed live with the existing pure `missingDays()` over staged rows plus the submitted set.
   - The ingest's own run report already works these out, but only into the Lambda's return value.
3. **GM day page** shows bank-side rows (Unexpected, Ambiguous) whose outlet is that GM's outlet. Old rows that never got an outlet stay in the all-outlets view only.
4. **The combined view is labelled "All outlets".** Today the header takes the name of whichever outlet has sales.
5. **Bank payments are filed under the business day.** A payment before 05:00 IST counts under the day before, the same rule as POS (`Business window` commit 62c0c13).
   - Applies to `bankBusinessDate` and the day view together, so the strip and the day page agree.
   - Re-run `scripts/backfillMprBankOpen.ts` to refile existing `mpr_bank_open` rows.
   - Payments whose file carries no time keep their calendar date.

### Deploy 4: no "newest 200 runs" reads, and Open MPR Items back

This is the largest step. It gets its own short design before building, because it is the start of the per-transaction table work.

**Requirements:**
- The settled-key lookup (`listDayRows`' `settledKeys`, `loadRecentSettledKeys`) and the day view's run window read from per-row tables by key or date. These are `mpr_bank_open`, `mpr_day_cleared`, and a settled-keys table if one is needed (DDL by the user).
- They no longer read the newest N runs.
- Backfilled from all stored runs.
- Open MPR Items lists open rows from those tables, under 6 MB.
- Deploy 1's look-back-from-start-date shortcut is removed.

## For the team (no code)

- **Submit the 13 missing POS days.**
- **Get AMEX exports sent again,** from 2 Dec onward.
- **BLRT HDFC card:**
  - find its merchant ID and PDF password, so its report can be read;
  - get the POS to record the real RRN on card sales. 147 sales (₹2.6L) carry invoice numbers like `000000001974`.
- **Say what Kotak 0276480 and HDFC 73879 are.** Until then they show under "Unknown terminal".

## Tests (each named after its incident)

- "HDFC card dates survive the CSV round trip (PUNT 3 Nov, `03-11-26` read as 11 Mar)"
- "A terminal mapped after staging gives its staged rows the outlet (PUNT card 29–30 Nov)"
- "An unknown terminal is listed at once, not held for every outlet (Kotak 0276480, 4–5 Dec)"
- "A re-read October file does not bring back settled payments"
- "A re-read file's already-reported payment is not listed twice"
- "An empty Payment Report is refused without the Closed tick (PUNT 27 Nov)"
- "A ZIP for other days is refused (PUNT 27 Nov ZIP for 21–22 Nov)"
- "A sealed day reopens only with an admin's approval and reason"
- "A GM's day page shows its outlet's Unexpected"
- "A 01:30 bank payment counts under the previous business day"
- "Day view and settled lookup reach runs older than the newest 200"

## Decided

**By the user:**
- Approach A, all four deploys and both repairs.
- Admins may lift the sealed-day lock. This was part of A as proposed.

**My calls** (the user can overrule):
- **Terminal map stays in code.** It changes rarely, and a pipeline deploy takes minutes.
- **0276480 and 73879 are shown as "Unknown terminal", not dropped.** I earlier proposed parking them as not ours, but 0276480's dates line up with BAGT's unsubmitted 4–5 Dec, so dropping them could lose real BAGT money.
- **Feeds board on screen, no email** for now.
- **The repair's settled check looks back from the start date** until Deploy 4 replaces it.
- **Repair 1 re-reads every bank file up to 7 Dec,** not just the files behind the known stranded days. This also covers PUNT 31 Oct, which is still unsubmitted, and any stranding the audit didn't spot.

## Reviewer's questions (14 Dec)

**Settled by me:**
- **Status script:** a committed read-only `apps/api/scripts/mprAuditStatus.ts`. It counts each outlet-day with the server's own day view (`listDayRows` plus `buildDaySession` tiles, the same path as the audit's 150/93/46/11 baseline). The requeue script gets committed to this repo too.
- **The experimental branch's uncommitted `routes/sessions.ts` rewrite** (in `/Users/headoffice/RECON`) is not part of this work. Deploy 2 builds on `ci/pipeline`, as production images do.

**For the user, before Deploy 2:**
1. Is a sealed-day reopen single-use (closes again after one resubmission)? And does the GM ask and an admin approve, or does the admin grant it directly?
2. Who may tick "Closed / no sales", and does it need an admin's sign-off? A GM-only tick would let a PUNT 27 Nov through again with one click. May a closed day come with an empty ZIP, or none?

**For the user, before Deploy 3:**
- Moving bank payments to the business day reverses a deliberate earlier rule, pinned by the test "files a bank payment under its own calendar date, as the day view does, even one made before 05:00 IST".

## Status (14 Dec, evening)

**The user's answers:**
- **Sealed day:** the GM asks, an admin approves, and it stays open, like a re-run approval.
- **Closed tick:** a GM's tick is enough.
- **Bank payments:** filed under the business day.
- **Push:** Deploys 1–2 held for now.

**Built and committed, not pushed:**
- Deploy 1: af67b20, 873ede4, 0364532
- Deploy 2: f4fd15d, b2f6f3e
- Deploy 3: 0e180a0, d986ab2

All tests, the type check, the page-figures lint and the website build pass. No DDL needed.

**Corrections from building it:**
- **AMEX did not stop after 1 Dec.** Exports dated 4 Dec (covering 30 Nov – 2 Dec) and 13 Dec (covering 9–11 Dec) arrived. What's missing is **3–8 Dec**, plus anything after 11 Dec.
- **Kotak 0276480** is still active through 12 Dec: 1,898 payments, ₹10.4L.
- **BAGT** is unsubmitted for every day from 5 to 13 Dec.
- **Bank times:** Kotak, Pinelabs and HDFC card give no time, so only HDFC UPI and AMEX payments move under the business-day rule.

**After the push (production writes, each needs the user's OK):**
1. Re-run `scripts/backfillMprBankOpen.ts`, so existing open bank rows are refiled under their business day. Until then the strip keeps the old dates for old rows.
2. Repair 1 (re-read old files).
3. Repair 2 (redo PUNT 27 Nov).

Deploy 4 still needs its own short design.

## Left to the builder

- Exactly where each check lives, following the surrounding code.
- Batch sizes for Repair 1.
- Whether `approval_requests` needs a column for the reopen reason and kind (propose the DDL if so).
- The thresholds' exact wording on screen.
- Whether the PUNT HDFC card MIDs belong in `MAIL_SOURCES.daily`.

## Risks

- **Repair 1 volume.** Roughly 50 days × about 10 files. Too big for one Lambda run, hence the batches.
- **Repair 2 replacing data.** A redo replaces the 27 Nov session, including anything recorded on it. That's why it's listed and checked with the user first.
- **Deploy 3's business-day change moves some existing Unexpected rows to the previous day.** The strip and day page must change together.
