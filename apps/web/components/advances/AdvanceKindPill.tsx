import { advanceKind } from '@toit/recon-core/display';

/** The small "Event advance" / "Cover charge" tag shown wherever an advance is listed. */
export function AdvanceKindPill({ advance }: { advance: { isCoverCharge?: boolean; voucherCode?: string | null } }) {
  const { kind, label } = advanceKind(advance);
  return <span className={`pill ml-2 ${kind === 'cover' ? 'pill-cover' : 'pill-accent'}`}>{label}</span>;
}
