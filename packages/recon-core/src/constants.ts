/**
 * Business constants, ported verbatim from `reconciliation (68).html` lines 456–519.
 *
 * Values here encode operational policy (which payment names route where, the
 * submission threshold, the store→outlet mapping). They are intentionally
 * unchanged from the legacy file — any edit is a business decision, not a
 * refactor.
 */

import type { FrsMethod, OutletCode, Tab } from './types.js';

// ── Remark vocabularies ───────────────────────────────────────────────────
// Shared by the Pinelabs, Cash, UPI and Bank panels.
export const REMARKS_EXCESS = [
  'Advance Received',
  'Tips',
  'Extra Payment Received',
  'Bill on Hold Cleared',
  'Angel Tree Card',
  // What's left of a New Year cover charge after it was applied: applying uses the advance's whole balance, so the unused part shows up as an excess that day.
  // (Called "Unused Cover Charge" before 14 Dec 2026; entries saved then keep that text.)
  'Unused New Year Cover Charge',
  'Other',
] as const;

export const REMARKS_SHORTAGE = [
  'Advance Applied',
  'Short Collection',
  'Other',
] as const;

export const REMARKS_ALL = [...REMARKS_EXCESS, ...REMARKS_SHORTAGE] as const;

/** Picked by hand only on the 31 Dec recon (applying a cover-charge advance adds it by itself). */
export const UNUSED_COVER_CHARGE_REMARK = 'Unused New Year Cover Charge';
export const isNewYearsEve = (businessDate: string | null | undefined): boolean => /^\d{4}-12-31$/.test(businessDate ?? '');

/** The remarks a dropdown offers on this recon: "Unused New Year Cover Charge" only on 31 Dec — or when the row already carries it, so an older entry still shows. */
export function offeredRemarks(list: readonly string[], businessDate: string | null | undefined, current = ''): readonly string[] {
  return list.filter((r) => r !== UNUSED_COVER_CHARGE_REMARK || isNewYearsEve(businessDate) || r === current);
}

export type RemarkExcess = (typeof REMARKS_EXCESS)[number];
export type RemarkShortage = (typeof REMARKS_SHORTAGE)[number];
export type Remark = (typeof REMARKS_ALL)[number] | 'Paid In' | 'Paid Out' | 'TDS Deducted';

// ── Cash-tab-only remarks — same list as above, plus Paid In/Out ──────────
export const CASH_REMARKS_EXCESS = ['Paid In', ...REMARKS_EXCESS] as const;
export const CASH_REMARKS_SHORTAGE = ['Paid Out', ...REMARKS_SHORTAGE] as const;

/**
 * Shortage remarks for traceable, corporate-payment sources — same list as
 * `REMARKS_SHORTAGE`, plus "TDS Deducted". TDS withholding happens on the
 * Bank tab (NEFT/RTGS from a corporate client) and on individual Pinelabs/
 * HDFC-UPI/HDFC-Link transaction-level rows (a corporate card/UPI/payment-
 * link payment can be TDS-deducted the same way) — but never on Cash or the
 * aggregate/consumer UPI tab, so this stays off `REMARKS_SHORTAGE` itself
 * rather than leaking onto every tab that shares it.
 */
export const REMARKS_SHORTAGE_WITH_TDS = [...REMARKS_SHORTAGE, 'TDS Deducted'] as const;

/**
 * Remarks treated as routine, day-to-day bookkeeping rather than something
 * needing a second look — a submitted session carrying only these (or none
 * at all) colors green on the submission calendar; any other remark present
 * (Short Collection, Other, TDS Deducted, Paid In/Out, Extra Payment
 * Received) colors it yellow instead, flagging it for review.
 */
export const ROUTINE_REMARKS = ['Tips', 'Advance Received', 'Advance Applied', 'Bill on Hold Cleared', 'Angel Tree Card'] as const;

/** Price of one Angel Tree Card per outlet (18 Dec 2026: PUNT ₹500, BLRT and BAGT ₹550); a guest may pay more for one, and the whole payment counts towards the cards. */
export const ANGEL_TREE_CARD_PRICE: Record<OutletCode, number> = { BLRT: 550, BAGT: 550, PUNT: 500 };

/** Why an "Angel Tree Card" justification of `amount` for `cards` cards at `outlet` is refused, or null when it is fine: at least one card's price, and a whole number of cards from 1 to amount ÷ price (₹1,100 at ₹550 → 1 or 2, never 3). */
export function angelTreeCardsError(amount: number, cards: number | null | undefined, outlet: OutletCode): string | null {
  const price = ANGEL_TREE_CARD_PRICE[outlet];
  const max = Math.floor((amount + 0.005) / price);
  if (max < 1) return `An Angel Tree Card at ${outlet} needs at least ₹${price} — this difference is smaller.`;
  if (cards == null) return 'How many Angel Tree Cards were sold?';
  if (!Number.isInteger(cards) || cards < 1 || cards > max) {
    return max === 1 ? `₹${amount} covers exactly 1 Angel Tree Card.` : `₹${amount} covers ${Array.from({ length: max }, (_, i) => i + 1).join(' or ')} Angel Tree Cards — not ${cards}.`;
  }
  return null;
}

/** Remarks that require the Bill Number / Reason fields (Cash tab only). */
export const CASH_BILL_REMARKS = ['Paid In', 'Paid Out'] as const;

/** Remarks that pop a modal to capture supplementary details, across every context. */
export const MODAL_REMARKS = [
  'Advance Received',
  'Advance Applied',
  'Bill on Hold Cleared',
  'Extra Payment Received',
  'Short Collection',
  'Other',
  'TDS Deducted',
  'Angel Tree Card',
] as const;

/**
 * On the UPI aggregate tab, every remark requires a 12-digit RRN except
 * these four — they represent money with no identifiable UPI transaction of
 * its own; whatever *was* actually collected reconciles through normal
 * transaction matching, not this form.
 */
export const NO_RRN_REMARKS = ['Bill on Hold Cleared', 'Advance Applied', 'Short Collection', 'Other', 'Unused New Year Cover Charge'] as const;

/** Sources a Bills-on-Hold clearance can be attributed to when opened from the BOH tab directly. */
export const BOH_SOURCES = ['Cash', 'Static UPI', 'Pinelabs', 'MPR'] as const;

/** Net-unexplained ceiling (₹) above which a session cannot be submitted. */
export const THRESHOLD = 300;

/**
 * Amount tolerance (₹) below which two figures are treated as equal.
 * The legacy code inlined `0.5` at every comparison site; naming it keeps
 * every comparison provably consistent.
 */
export const AMOUNT_EPSILON = 0.5;

// ── Payment-name → panel routing ──────────────────────────────────────────
// "Paper POS" is a third Pinelabs payment-mode variant alongside Card/UPI —
// paid in person via a physical paper slip rather than a card/UPI tap, but
// still a real terminal transaction with its own RRN (the terminal's own
// "PAPER POS" rows used to be excluded from recon entirely; see
// `parsers/transactionsZip.ts`'s doc comment for why that changed). Routed
// into the same 'pinelabs' bucket as Card/UPI, reconciled by RRN the same
// way — its own payment mode stays visible per-row via `ZipRow.paymentMode`
// wherever the UI already shows that (`PinelabsPanel`'s "Payment name"
// column), not via a separate tab/tile.
// "PINELABS-CI" is another Pinelabs payment-mode variant (POS); folds into
// the same bucket as the others above rather than its own tile — see this
// section's doc comment.
export const PINELABS_NAMES = ['pinelabs apos', 'manual apos', 'card/upi', 'card', 'paper pos', 'pinelabs-ci'];
export const SWIGGY_NAMES = ['swiggy', 'zomato'];
export const CASH_NAMES = ['cash'];
export const UPI_NAMES = ['hdfc static upi', 'kotak static upi'];
export const BILLS_NAMES = ['bills on hold', 'others'];
export const BANK_NAMES = ['bank transfer'];
// Confirmed against a real Payment Report export — the actual string is
// "HDFC Payment Link", not the assumed "HDFC Link". Substring-matched (like
// Bank/Pinelabs) rather than exact, so either wording is accepted.
export const HDFC_LINK_NAMES = ['hdfc payment link', 'hdfc link'];
// Digitory's online payments — exact match, like Cash/UPI.
export const DIGITORY_NAMES = ['payment_gateway'];

/**
 * Routes a Payment Report `paymentName` to its panel.
 *
 * Match semantics differ per family and are preserved exactly as in the legacy
 * file: Pinelabs/Swiggy/Bills/Bank use substring matching, Cash and UPI require
 * an exact (lowercased, trimmed) equality. Order matters — the first family to
 * match wins.
 */
export function routePayName(pn: string | null | undefined): Tab {
  const n = (pn || '').trim().toLowerCase();
  if (PINELABS_NAMES.some((x) => n === x || n.includes(x))) return 'pinelabs';
  if (SWIGGY_NAMES.some((x) => n.includes(x))) return 'swiggy';
  if (CASH_NAMES.includes(n)) return 'cash';
  if (UPI_NAMES.includes(n)) return 'upi';
  if (BILLS_NAMES.some((x) => n.includes(x))) return 'bills';
  if (BANK_NAMES.some((x) => n.includes(x))) return 'bank';
  if (HDFC_LINK_NAMES.some((x) => n.includes(x))) return 'hdfc_link';
  if (DIGITORY_NAMES.includes(n)) return 'digitory';
  return 'other';
}

// ── Outlets ───────────────────────────────────────────────────────────────
export const OUTLET_NAMES: Record<OutletCode, string> = {
  BLRT: 'Toit Bengaluru',
  BAGT: 'Toit Bagmane',
  PUNT: 'Toit Pune',
};

export const OUTLET_CODES = Object.keys(OUTLET_NAMES) as OutletCode[];

/** Pinelabs terminal store names (lowercased) → outlet code. */
export const STORE_OUTLET_MAP: Record<string, OutletCode> = {
  'toit ammaeyav': 'BLRT',
  'toit- bangalore': 'BLRT',
  'toit orr east': 'BAGT',
  'toit orreast': 'BAGT',
  'toit- pune': 'PUNT',
  'toit bagmane cdukbyah': 'BAGT',
};

/** HDFC statement `City` column → outlet code. */
export const HDFC_STATEMENT_CITY_TO_OUTLET: Record<string, OutletCode> = {
  PUNE: 'PUNT',
  BANGALORE: 'BLRT',
  BENGALURU: 'BLRT',
};

/**
 * Resolves a terminal store name to an outlet code: exact match on the
 * normalised key first, then a bidirectional substring fallback.
 */
export function storeToOutlet(storeName: string | null | undefined): OutletCode | null {
  if (!storeName) return null;
  const key = storeName.trim().toLowerCase().replace(/\s+/g, ' ');
  const exact = STORE_OUTLET_MAP[key];
  if (exact) return exact;
  for (const [k, v] of Object.entries(STORE_OUTLET_MAP)) {
    if (key.includes(k) || k.includes(key)) return v;
  }
  return null;
}

/** Infers the outlet from the ZIP's store names — first resolvable one wins. */
export function detectOutletFromZip(
  zipInside: ReadonlyArray<{ store?: string }> | null | undefined,
): OutletCode | null {
  const storeNames = [...new Set((zipInside || []).map((r) => r.store).filter(Boolean))];
  for (const store of storeNames) {
    const detected = storeToOutlet(store);
    if (detected) return detected;
  }
  return null;
}

// ── Final Recon Summary method table ─────────────────────────────────────
/**
 * The FRS rows, in display order.
 *
 * `Pinelabs` is `source` because its truth is the terminal report, not the
 * drawer summary (which can itself contain clerical errors). `HDFC Static UPI`
 * is `conditional` — transaction-level when a statement is uploaded, drawer
 * otherwise. Swiggy and Zomato are POS-integrated and never block submission.
 */
export const FRS_METHODS: FrsMethod[] = [
  {
    label: 'Pinelabs',
    sourceType: 'source',
    prKeys: ['Pinelabs APOS', 'Manual APOS', 'Card/UPI'],
    sumKeys: ['Pinelabs APOS', 'Manual APOS', 'Card/UPI'],
  },
  {
    label: 'Swiggy',
    sourceType: 'drawer',
    prKeys: ['Swiggy', 'Swiggy-Online'],
    sumKeys: ['Swiggy', 'Swiggy-Online'],
    assumedReconciled: true,
    reconciledNote: 'POS integrated',
  },
  {
    label: 'Zomato',
    sourceType: 'drawer',
    prKeys: ['ZOMATO', 'Zomato-Online'],
    sumKeys: ['ZOMATO', 'Zomato-Online'],
    assumedReconciled: true,
    reconciledNote: 'POS integrated',
  },
  { label: 'Cash', sourceType: 'drawer', prKeys: ['Cash'], sumKeys: ['Cash'] },
  {
    label: 'HDFC Static UPI',
    sourceType: 'conditional',
    prKeys: ['HDFC Static UPI'],
    sumKeys: ['HDFC Static UPI'],
  },
  {
    label: 'Kotak Static UPI',
    sourceType: 'drawer',
    prKeys: ['Kotak Static UPI'],
    sumKeys: ['Kotak Static UPI'],
  },
  {
    label: 'Bills on Hold',
    sourceType: 'drawer',
    prKeys: ['Bills on Hold'],
    sumKeys: ['Bills on Hold'],
  },
  {
    label: 'Bank Transfer',
    sourceType: 'drawer',
    prKeys: ['Bank transfer'],
    sumKeys: ['Bank transfer'],
  },
  {
    label: 'HDFC Link',
    // Conditional, same as HDFC Static UPI: transaction-level (matched by
    // order number against an uploaded HDFC Payment Link report) when one
    // was uploaded, else the drawer comparison below — see
    // `frsRowAmounts()`'s own `m.label === 'HDFC Link'` branch.
    sourceType: 'conditional',
    // Confirmed against a real Payment Report: "HDFC Payment Link". Both
    // variants kept — prMap/sumMap key on the exact raw string, so a drawer
    // export using the shorter "HDFC Link" wording still resolves.
    prKeys: ['HDFC Payment Link', 'HDFC Link'],
    sumKeys: ['HDFC Payment Link', 'HDFC Link'],
  },
  {
    label: 'Digitory',
    // Conditional, same as HDFC Link: matched by Auth Code against an uploaded Digitory Report, else the Sale
    // Summary's own `PAYMENT_GATEWAY` line.
    sourceType: 'conditional',
    prKeys: ['PAYMENT_GATEWAY'],
    sumKeys: ['PAYMENT_GATEWAY'],
  },
  {
    label: 'Gift From Toit',
    sourceType: 'drawer',
    prKeys: ['Gift From Toit'],
    sumKeys: ['Gift From Toit'],
  },
  { label: 'Vouchers', sourceType: 'drawer', prKeys: ['VOUCHERS'], sumKeys: ['VOUCHERS'] },
];

/** Explanation categories offered in the FRS manual-explanation form. */
export const EXPLAIN_TYPES = [
  { value: '', label: 'Select type…' },
  { value: 'Advance Received', label: 'Advance Received', color: 'var(--ok)' },
  { value: 'Advance Applied', label: 'Advance Applied', color: 'var(--err)' },
  { value: 'Tips', label: 'Tips', color: 'var(--accent-t)' },
  { value: 'Manual APOS', label: 'Manual APOS', color: 'var(--pur-t)' },
  { value: 'Cash Variance', label: 'Cash Variance', color: 'var(--warn-t)' },
  { value: 'Other', label: 'Other', color: 'var(--t2)' },
] as const;
