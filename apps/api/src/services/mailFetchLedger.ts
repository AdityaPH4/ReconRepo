/**
 * What `mpr-mail-fetch` expects to receive, from whom, and what it has already
 * fetched. `MAIL_SOURCES` is the table of bank -> sender emails; the ledger
 * is one S3 JSON object (this Lambda has no database access) holding the
 * time each (bank, terminal, file date) was fetched. Together they tell a run
 * which days of the last `MAX_CATCH_UP_DAYS` are still missing, so it only
 * searches the senders that can fill them.
 */

export interface MailSource {
  bank: 'kotak' | 'hdfc_upi' | 'pinelabs' | 'amex' | 'hdfc_card';
  /** Lowercase addresses, same form as `MPR_SENDER_ALLOWLIST` (which still gates what is read). */
  senders: string[];
  /** Terminals that send a file every day. Empty: this bank doesn't send daily, so a quiet day is not a gap. */
  daily: string[];
}

export const MAIL_SOURCES: MailSource[] = [
  { bank: 'kotak', senders: ['kotakmerchants@edcstatements.com'], daily: ['0172757', '0176988', '0064746', '0215583', '0215585'] },
  { bank: 'hdfc_upi', senders: ['upi@hdfcbank.bank.in'], daily: ['JLM595', 'P15309', 'DPL922'] },
  { bank: 'pinelabs', senders: ['no-reply-billing@pinelabs.com'], daily: [] },
  { bank: 'amex', senders: ['reddybabu.bgk@ph4.in', 'aditya@ph4.in'], daily: [] },
  // Not daily: of the 19 merchant IDs HDFC sends under this sender, only one
  // (43156170) has a configured password so far — see `HDFC_CARD_PDF_PASSWORDS`.
  // `daily: []` means an unconfigured merchant's quiet days are never flagged missing.
  { bank: 'hdfc_card', senders: ['payoutreport@hdfcbank.bank.in'], daily: [] },
];

/**
 * `${bank}|${terminal}` → the outlet that terminal's money belongs to. Worked out from settled POS rows — the bank files
 * themselves name only the company or generic counters. A terminal missing here counts as every outlet's (see `mprStaging.ts`).
 * HDFC card terminals: the two PUNT ones are the only ones that took HDFC cards since 1 Nov (Pinelabs terminal data);
 * any other HDFC card merchant falls through to the "every outlet" wait.
 */
export const TERMINAL_OUTLETS: Record<string, string> = {
  'kotak|0064746': 'BLRT', 'kotak|0215583': 'BLRT', 'kotak|0172757': 'BAGT', 'kotak|0176988': 'BAGT', 'kotak|0215585': 'PUNT',
  'hdfc_upi|DPL922': 'PUNT', 'hdfc_upi|HNB400': 'PUNT', 'hdfc_upi|HNB402': 'PUNT', 'hdfc_upi|HNB393': 'PUNT', 'hdfc_upi|HNB399': 'PUNT', // HNB399: "TOIT BREWPUB PUNE 2"
  'hdfc_upi|P15309': 'BLRT', 'hdfc_upi|JLM595': 'BAGT',
  'hdfc_card|43156170': 'PUNT', 'hdfc_card|43156171': 'PUNT', 'hdfc_card|73879': 'BLRT', // 73879: HDFC "Corporate Email MPR" — BLRT's card terminal (user, 14 Dec)
};

/**
 * Terminals whose payments MPR ignores entirely: never staged, matched or listed. 0790431A0276480 takes payments at special
 * events, which are not reconciled here (the user, 14 Dec 2026).
 */
export const IGNORED_TERMINALS: ReadonlySet<string> = new Set(['kotak|0276480']);

export const isIgnoredTerminal = (bank: string, terminal: string): boolean => IGNORED_TERMINALS.has(`${bank}|${terminal}`);

export const outletOfTerminal = (bank: 'kotak' | 'hdfc_upi' | 'hdfc_card', terminal: string): string | null => TERMINAL_OUTLETS[`${bank}|${terminal}`] ?? null;

/** Furthest back a normal run reaches: covers a late or skipped day; anything older is a manual backfill. */
export const MAX_CATCH_UP_DAYS = 7;

/** `${bank}|${terminal}|${yyyy-mm-dd}` -> ISO time fetched (`seeded` when read off the processed folder). */
export type Ledger = Record<string, string>;

export interface FileClass {
  bank: MailSource['bank'];
  terminal: string;
  /** `yyyy-mm-dd`: the day the file is for (Kotak/HDFC: also the day it is mailed). */
  date: string;
}

export interface MissingFile {
  bank: MailSource['bank'];
  terminal: string;
  date: string;
}

const MONTHS: Record<string, string> = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };

export function classifyFile(name: string): FileClass | null {
  let m = /0790431A(\d+)_(\d{4})_(\d\d)_(\d\d)/.exec(name);
  if (m) return { bank: 'kotak', terminal: m[1]!, date: `${m[2]}-${m[3]}-${m[4]}` };
  m = /Merchant_Payout_Report_([A-Z0-9]+)_STID_\d+_(\d\d)-([A-Za-z]{3})-(\d{4})/.exec(name);
  const month = MONTHS[m?.[3]?.toLowerCase() ?? ''];
  if (m && month) return { bank: 'hdfc_upi', terminal: m[1]!, date: `${m[4]}-${month}-${m[2]}` };
  m = /Export_Report(\d\d)(\d\d)(\d{4})/.exec(name); // mmddyyyy
  if (m) return { bank: 'amex', terminal: '', date: `${m[3]}-${m[1]}-${m[2]}` };
  m = /^(?:x_)?(\d\d)(\d\d)(\d\d)_\d{4}_.*MerchantMpr/.exec(name); // batch report, yymmdd
  if (m) return { bank: 'pinelabs', terminal: '', date: `20${m[1]}-${m[2]}-${m[3]}` };
  m = /^FTD_(\d\d)(\d\d)(\d\d)_.*MerchantMpr/.exec(name); // consolidated report, ddmmyy
  if (m) return { bank: 'pinelabs', terminal: '', date: `20${m[3]}-${m[2]}-${m[1]}` };
  // `mailFetchService.ts`'s own HDFC-card PDF→CSV conversion names the result `hdfccard_<merchantId>_<yyyy-mm-dd>.csv`.
  m = /^hdfccard_(\w+)_(\d{4}-\d{2}-\d{2})/.exec(name);
  if (m) return { bank: 'hdfc_card', terminal: m[1]!, date: m[2]! };
  return null;
}

export function recordFile(ledger: Ledger, name: string, at: string): boolean {
  const c = classifyFile(name);
  if (c) ledger[`${c.bank}|${c.terminal}|${c.date}`] = at;
  return c != null;
}

export const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Today as an IST `yyyy-mm-dd`: the banks' files are dated in Indian time. */
export const istToday = (now = Date.now()): string => new Date(now + 5.5 * 3_600_000).toISOString().slice(0, 10);

/** First day a run searches: `MAX_CATCH_UP_DAYS` days ending today. */
export const windowStart = (today: string): string => addDays(today, -(MAX_CATCH_UP_DAYS - 1));

/** Daily files not yet fetched across the window, today included (today's may simply not have arrived yet). */
export function missingDaily(ledger: Ledger, today: string): MissingFile[] {
  const out: MissingFile[] = [];
  for (let i = MAX_CATCH_UP_DAYS - 1; i >= 0; i--) {
    const date = addDays(today, -i);
    for (const src of MAIL_SOURCES) for (const terminal of src.daily) if (!ledger[`${src.bank}|${terminal}|${date}`]) out.push({ bank: src.bank, terminal, date });
  }
  return out;
}

/** Allowlisted senders worth searching. A daily bank's sender is skipped once its whole window is in; every other sender (non-daily, or not in the table) is always searched. */
export function sendersToSearch(missing: MissingFile[], allowlist: string[]): string[] {
  const complete = new Set(MAIL_SOURCES.filter((s) => s.daily.length && !missing.some((m) => m.bank === s.bank)).flatMap((s) => s.senders));
  return allowlist.filter((s) => !complete.has(s));
}

/** What a run reports: newest file date per bank, and daily files still absent for days that have already ended. */
export function ledgerReport(ledger: Ledger, today: string): { lastFetched: Record<string, string>; missing: string[] } {
  const lastFetched: Record<string, string> = {};
  for (const key of Object.keys(ledger)) {
    const [bank, , date] = key.split('|') as [string, string, string];
    if (date > (lastFetched[bank] ?? '')) lastFetched[bank] = date;
  }
  return { lastFetched, missing: missingDaily(ledger, today).filter((m) => m.date < today).map((m) => `${m.bank} ${m.terminal} ${m.date}`) };
}

/** Drops entries older than a month so the object stays small. */
export function pruneLedger(ledger: Ledger, today: string): void {
  const oldest = addDays(today, -30);
  for (const key of Object.keys(ledger)) if (key.split('|')[2]! < oldest) delete ledger[key];
}
