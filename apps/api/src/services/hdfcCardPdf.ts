/**
 * The HDFC "card" source (`payoutreport@hdfcbank.bank.in`) sends one
 * password-protected PDF per merchant ID — the password is that merchant's
 * HDFC merchant ID (the bank states this in its own mail body). Each page's
 * transaction section is free text, not a table: `CR P2M <vpa> <txn date>
 * <settlement date> <amount> <RRN> <bank ref>`, one line per transaction.
 *
 * This runs in Stage A (`mailFetchService.ts`, no VPC) — it decrypts and
 * converts straight to the CSV shape `HDFC_CARD` in `@toit/mpr-core`'s
 * `ADAPTERS` expects, so Stage B never needs to know these files were ever
 * PDFs, or hold any password. See
 * docs/superpowers/specs/2026-11-19-mpr-staging-layer-design.md.
 *
 * Verified against 19 real files (1–23 Nov, merchant 43156170, 480
 * transaction lines): every line matched this regex, every disposition was
 * `CR` (no `DR` seen yet), and the first date was never later than the
 * second. Still, a file that doesn't fit this shape fails loudly (below)
 * rather than silently dropping rows — same "poison pill" protection as
 * every other bank adapter.
 */

import { hdfcCardKey } from '@toit/mpr-core';

/**
 * pdfjs-dist's Node build evaluates `new DOMMatrix()` at module load (a
 * rendering-path constant, `SCALE_MATRIX`) whether or not anything here ever
 * renders a page. It only gets a real DOMMatrix from its optional native
 * `@napi-rs/canvas` dependency — which fails to load across a cross-platform
 * build (a known npm bug, npm/cli#4828: the lockfile pins the binary for
 * whichever platform `npm install` last ran on, so a Linux Docker build
 * can't load the macOS one), crashing the whole Lambda at cold start.
 * `getTextContent()` (all this module calls) never touches a DOMMatrix
 * instance — only `CanvasGraphics` (actual rendering) does — so a stub that
 * merely exists, with no real matrix math, is enough.
 *
 * A plain top-level `import` can't fix this: ES module imports are hoisted
 * and evaluated before any of this file's own top-level code runs, however
 * the lines are ordered — so the polyfill has to run first, then pdfjs-dist
 * has to be loaded dynamically, not statically. Also means pdfjs-dist is
 * only ever loaded the first time an HDFC-card PDF actually shows up, not
 * on every cold start. Confirmed by reproducing the exact crash in a
 * linux/node:22 container (matching the Lambda image) and confirming this
 * fixes it there, and in Lambda.
 */
async function loadPdfjs() {
  const g = globalThis as { DOMMatrix?: unknown };
  if (typeof g.DOMMatrix === 'undefined') {
    g.DOMMatrix = class DOMMatrix {};
  }
  return import('pdfjs-dist/legacy/build/pdf.mjs');
}

/** Thrown when the given password is wrong for this PDF — distinct from a parse error, so the caller can report it separately (e.g. "check HDFC_CARD_PDF_PASSWORDS") instead of silently filing it as a bad file. */
export class HdfcCardPasswordError extends Error {}

const LINE_RE = /^\s*(CR|DR)\s+P2M\s+(\S+)\s+(\d{2}-\d{2}-\d{2})\s+(\d{2}-\d{2}-\d{2})\s+([\d.]+)\s+(\d+)\s+(\S+)/;
const TXN_SHAPED = /^\s*(?:CR|DR)\s+P2M\b/;

/**
 * The card section above the UPI one — one line per card sale:
 * `BAT <batch> <card type> <cat> <masked card> <txn dd-mm-yy> <settle dd-mm-yy> <approval> <gross intl> <gross domestic> <MDR rate> <MDR flat>`,
 * e.g. `BAT 26 VCO DD 416021XXXXXX4767 05-12-26 06-12-26 585559 0.00 420.00 0.40 0.00`.
 */
const CARD_RE =
  /^\s*BAT\s+(\d+)\s+([A-Z]{1,4})\s+([A-Z]{1,3})\s+(\d[\dX]{8,17}\d)\s+(\d{2}-\d{2}-\d{2})\s+(\d{2}-\d{2}-\d{2})\s+([A-Z0-9]{4,8})\s+([\d,]+\.\d+)\s+([\d,]+\.\d+)\s+[\d.]+\s+[\d.]+/;
/** Any record line with a masked card number — a card sale, or some other card record this reader doesn't know yet. */
const CARD_SHAPED = /^\s*[A-Z]{3}\s+\d+\s+[A-Z]{1,4}\s+[A-Z]{1,3}\s+\d{4,6}X{2,}\d{3,4}\b/;

const ddmmyyToIso = (d: string) => `20${d.slice(6, 8)}-${d.slice(3, 5)}-${d.slice(0, 2)}`;
const money = (s: string) => Number(s.replace(/,/g, ''));

export interface HdfcCardRow {
  /** UPI lines: the bank RRN. Card lines: approval code + transaction date (`hdfcCardKey`) — card sales carry no RRN. */
  rrn: string;
  grossAmount: number;
  /** PDF's own `dd-mm-yy` text — `normDate()`'s `dm4` branch already reads this format. */
  txnDate: string;
  settlementDate: string;
}

/**
 * `getTextContent()` returns a flat list of text fragments with no line
 * breaks of its own — reconstructed here from each fragment's y position
 * (its `transform[5]`): a new line starts whenever y moves by more than a
 * couple of PDF units from the line in progress. Verified against a real
 * file: 251 lines, matching a line-by-line reader (`pypdf`) exactly.
 */
function reconstructLines(items: Array<{ str?: string; transform?: number[] }>): string {
  const lines: string[] = [];
  let curY: number | null = null;
  let cur: string[] = [];
  for (const it of items) {
    if (it.str == null || !it.transform) continue;
    const y = Math.round(it.transform[5]!);
    if (curY === null || Math.abs(y - curY) > 2) {
      if (cur.length) lines.push(cur.join(''));
      cur = [];
      curY = y;
    }
    cur.push(it.str);
  }
  if (cur.length) lines.push(cur.join(''));
  return lines.join('\n');
}

/** Decrypts the PDF with pdfjs-dist and concatenates every page's reconstructed text. */
async function extractText(pdfBytes: Buffer, password: string): Promise<string> {
  try {
    const { getDocument } = await loadPdfjs();
    const doc = await getDocument({ data: new Uint8Array(pdfBytes), password, verbosity: 0 }).promise;
    let text = '';
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      text += reconstructLines(content.items as Array<{ str?: string; transform?: number[] }>) + '\n';
    }
    return text;
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (name === 'PasswordException') throw new HdfcCardPasswordError(`wrong password for this PDF`);
    throw err;
  }
}

/**
 * Pure line-parsing: every line that *looks* like a transaction (starts
 * `CR`/`DR P2M`) must fully match the strict regex, or the whole file is
 * rejected — a page-break split or a layout change is never silently
 * dropped. A day with zero transactions (a real, observed case) is fine:
 * zero txn-shaped lines is not a mismatch.
 */
export function parseHdfcCardText(text: string, filename: string, skipped: string[] = []): HdfcCardRow[] {
  const lines = text.split('\n');
  const rows: HdfcCardRow[] = [];
  let shaped = 0;
  let parsed = 0;
  for (const line of lines) {
    if (CARD_SHAPED.test(line)) {
      // A card sale line must parse in full; any other card record (none seen yet) is skipped and reported, not guessed at.
      if (!/^\s*BAT\s/.test(line)) {
        skipped.push(line.trim());
        continue;
      }
      shaped++;
      const c = CARD_RE.exec(line);
      if (!c) continue;
      parsed++;
      rows.push({ rrn: hdfcCardKey(c[7]!, ddmmyyToIso(c[5]!)), grossAmount: money(c[8]!) + money(c[9]!), txnDate: c[5]!, settlementDate: c[6]! });
      continue;
    }
    if (!TXN_SHAPED.test(line)) continue;
    shaped++;
    const m = LINE_RE.exec(line);
    if (!m) continue;
    parsed++;
    rows.push({ rrn: m[6]!, grossAmount: Number(m[5]), txnDate: m[3]!, settlementDate: m[4]! });
  }
  if (parsed !== shaped) {
    throw new Error(`${filename}: ${shaped - parsed} of ${shaped} transaction-shaped line(s) didn't match the expected layout — refusing to guess.`);
  }
  return rows;
}

/** CSV text in the shape `ADAPTERS.HDFC_CARD` expects (see `packages/mpr-core/src/adapters.ts`). */
export function toHdfcCardCsv(rows: HdfcCardRow[]): string {
  const lines = ['RRN,Txn Amt,Txn Date,Settlement Date'];
  for (const r of rows) lines.push(`${r.rrn},${r.grossAmount},${r.txnDate},${r.settlementDate}`);
  return lines.join('\n');
}

/** Decrypts + parses one HDFC-card PDF attachment, returning CSV bytes ready to upload to S3 pending. Throws `HdfcCardPasswordError` on a wrong password, or a plain `Error` on an unexpected layout — both are per-file, never fatal to the run. */
export async function convertHdfcCardPdf(pdfBytes: Buffer, password: string, filename: string): Promise<Buffer> {
  const text = await extractText(pdfBytes, password);
  const skipped: string[] = [];
  const rows = parseHdfcCardText(text, filename, skipped);
  if (skipped.length) console.warn(`[mail-fetch] ${filename}: ${skipped.length} card record line(s) of an unknown kind skipped, e.g. "${skipped[0]}"`);
  return Buffer.from(toHdfcCardCsv(rows), 'utf8');
}

/** HDFC_CARD_PDF_PASSWORDS: a merchant's own password (or list), and under `"*"` the shared list tried on every merchant. */
export type HdfcCardPasswords = Record<string, string | string[]>;

/** The passwords to try on one merchant's PDF, in order: its own entry, then the shared `"*"` list, then its merchant ID. */
export function hdfcCardPasswordCandidates(passwords: HdfcCardPasswords, merchantId: string): string[] {
  const list = (v: string | string[] | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
  return [...new Set([...list(passwords[merchantId]), ...list(passwords['*']), merchantId])].filter(Boolean);
}

/** Tries each password in turn and converts with the first that opens the PDF. `HdfcCardPasswordError` only when none does; any other error stops at once. */
export async function convertHdfcCardPdfTryingPasswords(
  pdfBytes: Buffer,
  passwords: readonly string[],
  filename: string,
  convert: typeof convertHdfcCardPdf = convertHdfcCardPdf,
): Promise<Buffer> {
  for (const password of passwords) {
    try {
      return await convert(pdfBytes, password, filename);
    } catch (err) {
      if (!(err instanceof HdfcCardPasswordError)) throw err;
    }
  }
  throw new HdfcCardPasswordError(`none of ${passwords.length} password(s) opened "${filename}"`);
}
