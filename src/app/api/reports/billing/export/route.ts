import { NextResponse } from "next/server";
import ExcelJS from "exceljs";
import { requireRole, projectsManagedBy } from "@/lib/auth";
import { projectDb } from "@/lib/db";
import { serverError } from "@/lib/route-helpers";
import { toDateInput } from "@/lib/dates";
import { todayIST } from "@/lib/allocations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NAVY = "FF212F60";
const GREEN = "FFE8F5E9";
const AMBER = "FFFFF8E1";
const RED = "FFFFEBEE";
const BLUE = "FFE3F2FD";

function escapeCsv(val: unknown): string {
  if (val === null || val === undefined) return '""';
  return `"${String(val).replace(/"/g, '""')}"`;
}

function titleCase(v: string | null | undefined): string {
  if (!v) return "";
  return v.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * GET /api/reports/billing/export?format=xlsx|csv&project=...&status=...&from=...&to=...
 *
 * Accessible to Admin, Finance & Accounts (all projects), and PM (managed projects).
 * Exports a complete multi-sheet Excel workbook or CSV of billing & invoicing details:
 *  - Sheet 1: Invoices & Billing (every invoice with dates, amounts, tax, status)
 *  - Sheet 2: Project Billing Summary (order value, invoiced, balance, billing %, counts)
 *  - Sheet 3: Executive Summary
 */
export async function GET(req: Request) {
  try {
    const auth = await requireRole(["admin", "finance", "pm"]);
    if (!auth.ok) return auth.response;

    const roles = [auth.session.role, ...(auth.session.additionalRoles || [])];
    const hasAllAccess = roles.includes("admin") || roles.includes("finance");
    const today = todayIST();

    const { searchParams } = new URL(req.url);
    const format = (searchParams.get("format") || "xlsx").toLowerCase();
    const projectFilter = searchParams.get("project") || "";
    const statusFilter = (searchParams.get("status") || "").toLowerCase();
    const fromDate = searchParams.get("from") || "";
    const toDate = searchParams.get("to") || "";

    let allowedProjectIds: string[] | null = null;
    if (!hasAllAccess) {
      const managed = await projectsManagedBy(auth.session.userId, true);
      allowedProjectIds = Array.from(managed);
      if (allowedProjectIds.length === 0) {
        return NextResponse.json(
          { error: "You have no managed projects to export billing details for." },
          { status: 403 }
        );
      }
    }

    let projQuery = projectDb("projects")
      .whereNull("scrapped_at")
      .select(
        "id",
        "code",
        "name",
        "client_company_name",
        "status",
        "po_details",
        "zoho_sales_order_ref",
        "budget_inr",
        "start_date",
        "planned_end_date",
        "actual_end_date"
      )
      .orderBy("code", "asc");

    if (allowedProjectIds) {
      projQuery = projQuery.whereIn("id", allowedProjectIds);
    }
    if (projectFilter) {
      projQuery = projQuery.where("id", projectFilter);
    }

    const projects = (await projQuery.catch(() => [])) as Record<string, unknown>[];
    const projectIds = projects.map((p) => String(p.id));
    const projectById = new Map<string, Record<string, unknown>>();
    for (const p of projects) projectById.set(String(p.id), p);

    // Fetch invoices from both `invoices` and `project_invoices` (if present), plus `sales_orders`
    const [invTableRows, projInvRows, salesOrderRows] =
      projectIds.length > 0
        ? await Promise.all([
            projectDb("invoices")
              .whereIn("project_id", projectIds)
              .orderBy("issue_date", "desc")
              .catch(() => [] as Record<string, unknown>[]),
            projectDb("project_invoices")
              .whereIn("project_id", projectIds)
              .orderBy("created_at", "desc")
              .catch(() => [] as Record<string, unknown>[]),
            projectDb("sales_orders")
              .whereIn("project_id", projectIds)
              .select("project_id", "amount", "invoiced_amount", "balance_amount", "currency")
              .catch(() => [] as Record<string, unknown>[]),
          ])
        : [[], [], []];

    interface NormalizedInvoice {
      id: string;
      projectId: string;
      projectCode: string;
      projectName: string;
      client: string;
      projectStatus: string;
      invoiceNumber: string;
      status: string;
      issueDate: string;
      dueDate: string;
      paidAt: string;
      baseAmount: number;
      taxAmount: number;
      totalAmount: number;
      notes: string;
    }

    const seenKeys = new Set<string>();
    const allInvoices: NormalizedInvoice[] = [];

    const pushInvoice = (r: Record<string, unknown>) => {
      const pid = String(r.project_id ?? "");
      const proj = projectById.get(pid);
      if (!proj) return;

      const invNum = String(r.invoice_number ?? r.number ?? "");
      const dedupKey = `${pid}:${invNum || r.id}`;
      if (seenKeys.has(dedupKey)) return;
      seenKeys.add(dedupKey);

      const rawStatus = String(r.status ?? "draft").toLowerCase();
      const issueDate = toDateInput((r.issue_date ?? r.invoice_date ?? r.created_at) as string);
      const dueDate = toDateInput(r.due_date as string);
      const paidAt = toDateInput(r.paid_at as string);
      const effectiveStatus =
        rawStatus !== "paid" && rawStatus !== "cancelled" && dueDate && dueDate < today
          ? "overdue"
          : rawStatus;

      if (statusFilter && statusFilter !== "all" && effectiveStatus !== statusFilter && rawStatus !== statusFilter) {
        return;
      }
      if (fromDate && issueDate && issueDate < fromDate) return;
      if (toDate && issueDate && issueDate > toDate) return;

      const baseAmount = Number(r.amount_inr ?? r.amount ?? 0);
      const taxAmount = Number(r.tax_amount_inr ?? r.tax_amount ?? 0);
      const totalAmount = Number(r.total_amount_inr ?? r.total_amount ?? baseAmount + taxAmount);

      allInvoices.push({
        id: String(r.id ?? dedupKey),
        projectId: pid,
        projectCode: String(proj.code ?? ""),
        projectName: String(proj.name ?? ""),
        client: String(r.client_name || proj.client_company_name || "Internal"),
        projectStatus: titleCase(String(proj.status ?? "")),
        invoiceNumber: invNum || "—",
        status: effectiveStatus,
        issueDate,
        dueDate,
        paidAt,
        baseAmount,
        taxAmount,
        totalAmount,
        notes: r.notes ? String(r.notes) : "",
      });
    };

    for (const r of invTableRows) pushInvoice(r);
    for (const r of projInvRows) pushInvoice(r);

    // Aggregate invoices & sales orders per project
    const invAggByProj = new Map<
      string,
      { count: number; invoiced: number; paidCount: number; paidAmt: number; pendingCount: number; overdueCount: number }
    >();
    for (const inv of allInvoices) {
      const cur = invAggByProj.get(inv.projectId) ?? {
        count: 0,
        invoiced: 0,
        paidCount: 0,
        paidAmt: 0,
        pendingCount: 0,
        overdueCount: 0,
      };
      cur.count += 1;
      if (inv.status !== "cancelled") cur.invoiced += inv.baseAmount;
      if (inv.status === "paid") {
        cur.paidCount += 1;
        cur.paidAmt += inv.totalAmount;
      } else if (inv.status === "overdue") {
        cur.overdueCount += 1;
      } else if (inv.status !== "cancelled") {
        cur.pendingCount += 1;
      }
      invAggByProj.set(inv.projectId, cur);
    }

    const soAggByProj = new Map<string, { amount: number; invoiced: number; balance: number }>();
    for (const so of salesOrderRows) {
      const pid = String(so.project_id ?? "");
      if (!pid) continue;
      const cur = soAggByProj.get(pid) ?? { amount: 0, invoiced: 0, balance: 0 };
      cur.amount += Number(so.amount ?? 0);
      cur.invoiced += Number(so.invoiced_amount ?? 0);
      cur.balance += Number(so.balance_amount ?? 0);
      soAggByProj.set(pid, cur);
    }

    // ── CSV Format ─────────────────────────────────────────────────
    if (format === "csv") {
      const headers = [
        "Invoice Number",
        "Project Code",
        "Project Name",
        "Client",
        "Project Status",
        "Invoice Status",
        "Issue Date",
        "Due Date",
        "Paid Date",
        "Base Amount (INR)",
        "Tax (INR)",
        "Total Amount (INR)",
        "Notes",
      ];
      const lines = [
        headers.join(","),
        ...allInvoices.map((inv) =>
          [
            escapeCsv(inv.invoiceNumber),
            escapeCsv(inv.projectCode),
            escapeCsv(inv.projectName),
            escapeCsv(inv.client),
            escapeCsv(inv.projectStatus),
            escapeCsv(titleCase(inv.status)),
            escapeCsv(inv.issueDate),
            escapeCsv(inv.dueDate),
            escapeCsv(inv.paidAt),
            inv.baseAmount.toFixed(2),
            inv.taxAmount.toFixed(2),
            inv.totalAmount.toFixed(2),
            escapeCsv(inv.notes),
          ].join(",")
        ),
      ];
      return new NextResponse(`\uFEFF${lines.join("\r\n")}`, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="billing_invoicing_report_${today}.csv"`,
          "Cache-Control": "no-store",
        },
      });
    }

    // ── Excel (.xlsx) Format ───────────────────────────────────────
    const wb = new ExcelJS.Workbook();
    wb.creator = "Acceleron Plus";
    wb.created = new Date();

    const styleHeader = (ws: ExcelJS.Worksheet, colEnd: string) => {
      const hdr = ws.getRow(1);
      hdr.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
      hdr.fill = { type: "pattern", pattern: "solid", fgColor: { argb: NAVY } };
      hdr.height = 24;
      ws.views = [{ state: "frozen", ySplit: 1 }];
      ws.autoFilter = { from: "A1", to: `${colEnd}1` };
    };

    // Sheet 1: Invoices & Billing
    const wsInv = wb.addWorksheet("Invoices & Billing");
    wsInv.columns = [
      { header: "Invoice Number", key: "inv_num", width: 20 },
      { header: "Project Code", key: "proj_code", width: 15 },
      { header: "Project Name", key: "proj_name", width: 34 },
      { header: "Client", key: "client", width: 24 },
      { header: "Project Status", key: "proj_status", width: 14 },
      { header: "Invoice Status", key: "inv_status", width: 14 },
      { header: "Issue Date", key: "issue_date", width: 14 },
      { header: "Due Date", key: "due_date", width: 14 },
      { header: "Paid Date", key: "paid_at", width: 14 },
      { header: "Base Amount (INR)", key: "base_amt", width: 18 },
      { header: "Tax (INR)", key: "tax_amt", width: 15 },
      { header: "Total Amount (INR)", key: "total_amt", width: 18 },
      { header: "Notes", key: "notes", width: 36 },
    ];
    styleHeader(wsInv, "M");

    for (const inv of allInvoices) {
      const row = wsInv.addRow({
        inv_num: inv.invoiceNumber,
        proj_code: inv.projectCode,
        proj_name: inv.projectName,
        client: inv.client,
        proj_status: inv.projectStatus,
        inv_status: titleCase(inv.status),
        issue_date: inv.issueDate,
        due_date: inv.dueDate,
        paid_at: inv.paidAt,
        base_amt: inv.baseAmount,
        tax_amt: inv.taxAmount,
        total_amt: inv.totalAmount,
        notes: inv.notes,
      });
      row.getCell("base_amt").numFmt = "#,##0.00";
      row.getCell("tax_amt").numFmt = "#,##0.00";
      row.getCell("total_amt").numFmt = "#,##0.00";

      const fill =
        inv.status === "paid"
          ? GREEN
          : inv.status === "overdue"
            ? RED
            : inv.status === "sent"
              ? BLUE
              : inv.status === "draft"
                ? AMBER
                : null;
      if (fill) {
        row.eachCell({ includeEmpty: false }, (cell) => {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fill } };
        });
      }
    }

    // Sheet 2: Project Billing Summary
    const wsProj = wb.addWorksheet("Project Billing Summary");
    wsProj.columns = [
      { header: "Project Code", key: "code", width: 15 },
      { header: "Project Name", key: "name", width: 34 },
      { header: "Client", key: "client", width: 24 },
      { header: "Status", key: "status", width: 14 },
      { header: "PO Details", key: "po", width: 24 },
      { header: "Sales Order Ref", key: "so_ref", width: 18 },
      { header: "Order Value (INR)", key: "order_val", width: 18 },
      { header: "Invoiced (Excl. GST, INR)", key: "invoiced_amt", width: 22 },
      { header: "Remaining Balance (INR)", key: "balance_amt", width: 22 },
      { header: "Billing %", key: "billing_pct", width: 12 },
      { header: "Invoices Count", key: "inv_count", width: 14 },
      { header: "Paid", key: "paid_cnt", width: 10 },
      { header: "Pending / Overdue", key: "open_cnt", width: 18 },
      { header: "Start Date", key: "start_date", width: 14 },
      { header: "Planned End", key: "planned_end", width: 14 },
      { header: "Actual End", key: "actual_end", width: 14 },
    ];
    styleHeader(wsProj, "P");

    let grandOrderValue = 0;
    let grandInvoiced = 0;
    let grandBalance = 0;

    for (const p of projects) {
      const pid = String(p.id);
      const invAgg = invAggByProj.get(pid);
      const soAgg = soAggByProj.get(pid);
      const orderVal = Number(p.budget_inr ?? soAgg?.amount ?? 0);
      const invoicedAmt = (invAgg?.invoiced ?? 0) + (soAgg?.invoiced ?? 0);
      const balanceAmt = orderVal - invoicedAmt;
      const billingPct = orderVal > 0 ? Math.round((invoicedAmt / orderVal) * 100) : 0;

      grandOrderValue += orderVal;
      grandInvoiced += invoicedAmt;
      grandBalance += balanceAmt;

      const row = wsProj.addRow({
        code: String(p.code ?? ""),
        name: String(p.name ?? ""),
        client: p.client_company_name ? String(p.client_company_name) : "Internal",
        status: titleCase(String(p.status ?? "")),
        po: p.po_details ? String(p.po_details) : "",
        so_ref: p.zoho_sales_order_ref ? String(p.zoho_sales_order_ref) : "",
        order_val: orderVal,
        invoiced_amt: invoicedAmt,
        balance_amt: balanceAmt,
        billing_pct: `${billingPct}%`,
        inv_count: invAgg?.count ?? 0,
        paid_cnt: invAgg?.paidCount ?? 0,
        open_cnt: (invAgg?.pendingCount ?? 0) + (invAgg?.overdueCount ?? 0),
        start_date: toDateInput(p.start_date as string),
        planned_end: toDateInput(p.planned_end_date as string),
        actual_end: toDateInput(p.actual_end_date as string),
      });
      row.getCell("order_val").numFmt = "#,##0.00";
      row.getCell("invoiced_amt").numFmt = "#,##0.00";
      row.getCell("balance_amt").numFmt = "#,##0.00";
    }

    // Sheet 3: Executive Summary
    const wsSummary = wb.addWorksheet("Summary");
    wsSummary.columns = [
      { header: "Metric", key: "metric", width: 34 },
      { header: "Value", key: "value", width: 26 },
    ];
    const sh = wsSummary.getRow(1);
    sh.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 11 };
    sh.fill = { type: "pattern", pattern: "solid", fgColor: { argb: NAVY } };
    sh.height = 24;
    wsSummary.getColumn("metric").font = { bold: true };

    const paidTotal = allInvoices.filter((i) => i.status === "paid").reduce((s, i) => s + i.totalAmount, 0);
    const overdueTotal = allInvoices.filter((i) => i.status === "overdue").reduce((s, i) => s + i.totalAmount, 0);
    const pendingTotal = allInvoices
      .filter((i) => i.status !== "paid" && i.status !== "overdue" && i.status !== "cancelled")
      .reduce((s, i) => s + i.totalAmount, 0);

    const roleLabel = roles.includes("admin")
      ? "Admin"
      : roles.includes("finance")
        ? "Finance & Accounts"
        : "Project Manager";

    [
      ["Report Date", today],
      ["Total Projects Included", projects.length],
      ["Total Order Value (INR)", `₹${grandOrderValue.toLocaleString("en-IN")}`],
      ["Total Invoiced Amount (INR)", `₹${grandInvoiced.toLocaleString("en-IN")}`],
      ["Total Remaining Balance (INR)", `₹${grandBalance.toLocaleString("en-IN")}`],
      ["Overall Billing %", grandOrderValue > 0 ? `${Math.round((grandInvoiced / grandOrderValue) * 100)}%` : "0%"],
      ["Total Invoice Records", allInvoices.length],
      ["Paid Invoices Total (INR)", `₹${paidTotal.toLocaleString("en-IN")}`],
      ["Pending Invoices Total (INR)", `₹${pendingTotal.toLocaleString("en-IN")}`],
      ["Overdue Invoices Total (INR)", `₹${overdueTotal.toLocaleString("en-IN")}`],
      ["Generated By", `${auth.session.fullName || "User"} (${roleLabel})`],
      ["Generated At", new Date().toLocaleString("en-IN")],
    ].forEach(([metric, value]) => wsSummary.addRow({ metric, value }));

    const buffer = await wb.xlsx.writeBuffer();
    return new NextResponse(Buffer.from(buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="billing_invoicing_report_${today}.xlsx"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return serverError("reports.billing.export", err);
  }
}
