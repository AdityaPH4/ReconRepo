'use client';

/**
 * Payment Gateway payments with no Auth Code (14 Dec 2026): they can't be checked against anything, so the server leaves
 * them out of the Digitory payment total and lists them here as ambiguous. The difference they leave against the drawer
 * is explained by the GM like any other.
 */

import { fmt } from '@toit/recon-core/display';

type Row = { orderNo: string; date: string; customer: string; employee: string; amount: number | null };

export function DigitoryNoAuth({ rows }: { rows: readonly Row[] }) {
  if (!rows.length) return null;
  return (
    <div className="panel mt-4">
      <h3 className="panel-section-title">Ambiguous — no Auth Code ({rows.length})</h3>
      <div className="alert alert-warn mx-5 mb-3">
        <span>⚠</span>
        <span>Not counted in the Digitory payment total. Explain the difference this leaves on the Digitory tab.</span>
      </div>
      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>Order no</th>
              <th>Date</th>
              <th>Customer</th>
              <th className="num">Amount</th>
              <th>Employee</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={`${r.orderNo}-${i}`}>
                <td>{r.orderNo}</td>
                <td>{r.date}</td>
                <td>{r.customer}</td>
                <td className="num">{fmt(r.amount)}</td>
                <td>{r.employee}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
