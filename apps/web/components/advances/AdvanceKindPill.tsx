import { advanceKind } from '@toit/recon-core/display';

/** The small "Event advance" / "New Year cover charge" tag shown wherever an advance is listed. */
export function AdvanceKindPill({ advance }: { advance: { isCoverCharge?: boolean } }) {
  const { kind, label } = advanceKind(advance);
  return <span className={`pill ml-2 ${kind === 'cover' ? 'pill-cover' : 'pill-accent'}`}>{label}</span>;
}
