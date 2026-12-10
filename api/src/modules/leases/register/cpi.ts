// Inflation (CPI) updates across many leases (pure rules, unit tested). The update itself is an "index" lease event per
// lease (IFRS 16.42(b): remeasured with the revised payments at the original discount rate), sent to a reviewer.

type Step = { from: string; amount: string };
type Terms = { paymentRule?: { amount?: string; frequency?: string; amountSteps?: Step[] } | null } | null | undefined;

/** The rent per payment in force on a date: the latest reset (an earlier CPI update or step) on or before it, else the base. */
export function rentOn(terms: Terms, on: string): string | null {
  const r = terms?.paymentRule;
  if (!r?.amount) return null;
  const steps = [...(r.amountSteps ?? [])].filter((s) => s.from <= on).sort((a, b) => a.from.localeCompare(b.from));
  return steps.length ? steps[steps.length - 1].amount : r.amount;
}

/** Index-linked rent: the base rent scaled by the new index over the base index, to the cent (half up). */
export function byIndex(baseRent: string, baseIndex: string, newIndex: string): string | null {
  const b = Number(baseRent), i0 = Number(baseIndex), i1 = Number(newIndex);
  if (!(b > 0 && i0 > 0 && i1 > 0)) return null;
  return (Math.round(((b * i1) / i0) * 100 + Number.EPSILON) / 100).toFixed(2);
}

/** Rent moved by a percentage (inflation for the year), to the cent (half up). */
export function byPct(rent: string, pct: string): string | null {
  const r = Number(rent), p = Number(pct);
  if (!(r > 0) || !Number.isFinite(p) || p <= -100) return null;
  return (Math.round(r * (1 + p / 100) * 100 + Number.EPSILON) / 100).toFixed(2);
}
