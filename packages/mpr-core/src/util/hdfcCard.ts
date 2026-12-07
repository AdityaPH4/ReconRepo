/**
 * HDFC card payments have no usable RRN: the card section of HDFC's merchant payment report (the `BAT …` lines)
 * carries none, and the Pinelabs terminal records only a running counter (`000000000245`) in its place. What both
 * sides do carry is the card's approval code. A card line is therefore keyed by approval code + transaction date —
 * built here, once, for the PDF reader (which writes it as the row's RRN) and the matcher (which looks it up).
 */

import { normRRN } from './normalize.js';

/** `yyyy-mm-dd` → the key a card line is filed under, e.g. approval `585559` on 5 Dec 2026 → `585559051226`. */
export function hdfcCardKey(approvalCode: string, isoDate: string): string {
  const code = approvalCode.trim().toUpperCase();
  return normRRN(`${code}${isoDate.slice(8, 10)}${isoDate.slice(5, 7)}${isoDate.slice(2, 4)}`)!;
}
