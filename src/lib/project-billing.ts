import { projectDb } from "./db.ts";

export interface ProjectBillingSummary {
  orderValue: number;
  pmtInvoicesNet: number;
  zohoInvoicedAmount: number;
  invoicedAmount: number;
  balanceAmount: number;
}

function round2(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

/**
 * Computes a project's invoiced amount (strictly EXCLUDING GST/tax) and
 * remaining contract balance (`orderValue - invoicedAmount`), and persists
 * `invoiced_amount` and `balance_amount` on `project_db.projects`.
 *
 * - Sums `invoices.amount_inr` (taxable base amount without GST/tax) for all
 *   non-cancelled invoices linked to the project.
 * - Preserves any historical Zoho Sales Order `sales_orders.invoiced_amount`
 *   linked to the project (since Zoho SO imports do not create rows in `invoices`).
 */
export async function recalculateProjectBillingBalance(
  projectId: string,
  persist = true
): Promise<ProjectBillingSummary> {
  const project = await projectDb("projects")
    .where("id", projectId)
    .first<{ id: string; budget_inr?: string | number | null; invoiced_amount?: string | number | null }>();

  const orderValue = round2(Number(project?.budget_inr ?? 0));

  // Sum taxable base amount (amount_inr, excluding GST/tax) from invoices table
  const invRow = await projectDb("invoices")
    .where("project_id", projectId)
    .whereNot("status", "cancelled")
    .sum<{ total: string | number | null }>("amount_inr as total")
    .first()
    .catch(() => ({ total: 0 }));

  const pmtInvoicesNet = round2(Number(invRow?.total ?? 0));

  // Sum any Zoho-imported sales_orders.invoiced_amount linked to this project
  let zohoInvoicedAmount = 0;
  try {
    const hasSoTable = await projectDb.schema.hasTable("sales_orders");
    if (hasSoTable) {
      const soRow = await projectDb("sales_orders")
        .where("project_id", projectId)
        .sum<{ total: string | number | null }>("invoiced_amount as total")
        .first();
      zohoInvoicedAmount = round2(Number(soRow?.total ?? 0));
    }
  } catch {
    zohoInvoicedAmount = 0;
  }

  const invoicedAmount = round2(zohoInvoicedAmount + pmtInvoicesNet);
  const balanceAmount = round2(orderValue - invoicedAmount);

  if (persist && project) {
    await projectDb("projects")
      .where("id", projectId)
      .update({
        invoiced_amount: invoicedAmount,
        balance_amount: balanceAmount,
        updated_at: new Date(),
      })
      .catch((err) => {
        console.error("[project-billing] Failed to persist balance_amount:", err);
      });
  }

  return {
    orderValue,
    pmtInvoicesNet,
    zohoInvoicedAmount,
    invoicedAmount,
    balanceAmount,
  };
}
