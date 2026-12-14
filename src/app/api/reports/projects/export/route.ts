import { NextResponse } from "next/server";
import ExcelJS from "exceljs";
import { requireRole } from "@/lib/auth";
import { identityDb, itsmDb, projectDb } from "@/lib/db";
import { serverError } from "@/lib/route-helpers";
import { toDateInput } from "@/lib/dates";
import { todayIST } from "@/lib/allocations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NAVY = "FF212F60";
const GREEN = "FFE8F5E9";
const BLUE = "FFE3F2FD";
const AMBER = "FFFFF8E1";
const RED = "FFFFEBEE";
const SLATE = "FFF1F5F9";

function escapeCsv(val: unknown): string {
  if (val === null || val === undefined) return '""';
  return `"${String(val).replace(/"/g, '""')}"`;
}

function titleCase(s: string): string {
  return s
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function isPoDoc(doc: Record<string, unknown>): boolean {
  const cat = String(doc.category ?? "").toLowerCase();
  const title = String(doc.title ?? "").toLowerCase();
  const file = String(doc.file_name ?? doc.original_filename ?? "").toLowerCase();
  return (
    cat.includes("po") ||
    cat.includes("purchase") ||
    cat.includes("order") ||
    cat.includes("contract") ||
    cat.includes("sow") ||
    /\bpo\b|purchase.?order|sales.?order/i.test(title) ||
    /\bpo\b|purchase.?order|sales.?order/i.test(file)
  );
}

/**
 * GET /api/reports/projects/export?format=xlsx|csv&status=all|active|closed|delayed
 *
 * Exports a comprehensive Projects Master Report containing:
 *  - Sheet 1: Projects Master Report (code, name, client, status, schedule health,
 *    phase, PM/DM, PO details, Sales Order details, Order Value, CR Value,
 *    Invoiced excl. GST, Remaining Balance, Start Date, Planned End, Closing / Actual End Date, etc.)
 *  - Sheet 2: Sales Orders & PO Register (all linked sales_orders rows)
 *  - Sheet 3: Summary by Status
 */
export async function GET(req: Request) {
  try {
    const auth = await requireRole(["admin", "pm", "finance"]);
    if (!auth.ok) return auth.response;

    const { searchParams } = new URL(req.url);
    const format = (searchParams.get("format") || "xlsx").toLowerCase();
    const statusFilter = (searchParams.get("status") || "all").toLowerCase();
    const today = todayIST();

    const session = auth.session;
    const isAdminOrFinance =
      session.role === "admin" ||
      session.role === "finance" ||
      Boolean(session.additionalRoles?.includes("admin")) ||
      Boolean(session.additionalRoles?.includes("finance"));

    const [projectsRaw, users, teamRows, salesOrders, invoices, projectDocs, contexts] =
      await Promise.all([
        projectDb("projects")
          .whereNull("scrapped_at")
          .select(
            "id",
            "code",
            "name",
            "client_company_name",
            "status",
            "category",
            "project_type",
            "classification",
            "po_details",
            "zoho_sales_order_ref",
            "zoho_books_ref",
            "budget_inr",
            "initial_order_value_inr",
            "cr_value_inr",
            "invoiced_amount",
            "balance_amount",
            "currency",
            "start_date",
            "planned_end_date",
            "actual_end_date",
            "project_manager_user_id",
            "delivery_manager_user_id",
            "is_ams"
          )
          .orderBy("code", "asc")
          .catch(() => [] as Record<string, unknown>[]),
        identityDb("users")
          .select("id", "full_name", "email")
          .catch(() => [] as Record<string, unknown>[]),
        projectDb("project_team_members")
          .where(function () {
            this.where("is_active", true).orWhereNull("is_active");
          })
          .select("project_id", "user_id", "user_name", "role_in_project")
          .catch(() => [] as Record<string, unknown>[]),
        projectDb("sales_orders")
          .leftJoin("projects", "sales_orders.project_id", "projects.id")
          .select(
            "sales_orders.*",
            "projects.code as linked_project_code",
            "projects.name as linked_project_name"
          )
          .orderBy("sales_orders.created_at", "desc")
          .catch(() => [] as Record<string, unknown>[]),
        projectDb("invoices")
          .whereNot("status", "cancelled")
          .select("project_id", "amount_inr", "total_amount_inr", "status")
          .catch(() => [] as Record<string, unknown>[]),
        projectDb("project_documents")
          .select("project_id", "title", "category", "file_name", "original_filename")
          .catch(() => [] as Record<string, unknown>[]),
        itsmDb("project_contexts")
          .select("project_db_id", "project_code", "current_phase")
          .catch(() => [] as Record<string, unknown>[]),
      ]);

    // Scope projects for PMs who are not admin/finance
    let projects = projectsRaw;
    if (!isAdminOrFinance) {
      const memberProjectIds = new Set(
        teamRows
          .filter((t) => String(t.user_id ?? "") === session.userId)
          .map((t) => String(t.project_id ?? ""))
      );
      projects = projectsRaw.filter(
        (p) =>
          String(p.project_manager_user_id ?? "") === session.userId ||
          String(p.delivery_manager_user_id ?? "") === session.userId ||
          memberProjectIds.has(String(p.id))
      );
    }

    const userMap = new Map<string, string>();
    for (const u of users) {
      userMap.set(String(u.id), String(u.full_name || u.email || ""));
    }

    const teamCountByProj = new Map<string, number>();
    const teamPmsByProj = new Map<string, string[]>();
    for (const t of teamRows) {
      const pid = String(t.project_id ?? "");
      if (!pid) continue;
      teamCountByProj.set(pid, (teamCountByProj.get(pid) ?? 0) + 1);
      const role = String(t.role_in_project ?? "").toLowerCase();
      if (role === "pm" || role === "project_manager") {
        const name = String(t.user_name || userMap.get(String(t.user_id ?? "")) || "").trim();
        if (name) {
          const list = teamPmsByProj.get(pid) ?? [];
          if (!list.includes(name)) list.push(name);
          teamPmsByProj.set(pid, list);
        }
      }
    }

    const phaseByProjId = new Map<string, string>();
    const phaseByProjCode = new Map<string, string>();
    for (const c of contexts) {
      const ph = String(c.current_phase ?? "").trim();
      if (!ph) continue;
      if (c.project_db_id) phaseByProjId.set(String(c.project_db_id), ph);
      if (c.project_code) phaseByProjCode.set(String(c.project_code), ph);
    }

    const soByProj = new Map<string, Record<string, unknown>[]>();
    for (const so of salesOrders) {
      const pid = String(so.project_id ?? "");
      if (!pid) continue;
      const list = soByProj.get(pid) ?? [];
      list.push(so);
      soByProj.set(pid, list);
    }

    const invByProj = new Map<string, { count: number; netTotal: number }>();
    for (const inv of invoices) {
      const pid = String(inv.project_id ?? "");
      if (!pid) continue;
      const cur = invByProj.get(pid) ?? { count: 0, netTotal: 0 };
      cur.count += 1;
      cur.netTotal += Number(inv.amount_inr ?? 0);
      invByProj.set(pid, cur);
    }

    const poDocsByProj = new Map<string, string[]>();
    for (const d of projectDocs) {
      if (!isPoDoc(d)) continue;
      const pid = String(d.project_id ?? "");
      if (!pid) continue;
      const label = String(d.title || d.original_filename || d.file_name || "").trim();
      if (!label) continue;
      const list = poDocsByProj.get(pid) ?? [];
      list.push(label);
      poDocsByProj.set(pid, list);
    }

    const rows = projects
      .map((p) => {
        const pid = String(p.id);
        const code = String(p.code ?? "");
        const statusRaw = String(p.status ?? "active").toLowerCase();
        const startDate = toDateInput(p.start_date as string | Date | null) || "";
        const plannedEnd = toDateInput(p.planned_end_date as string | Date | null) || "";
        const actualEnd = toDateInput(p.actual_end_date as string | Date | null) || "";

        const isClosed = ["closed", "completed", "cancelled", "scrapped"].includes(statusRaw);
        const isDelayed = !isClosed && Boolean(plannedEnd && plannedEnd < today);
        const scheduleHealth = isClosed
          ? "Closed"
          : isDelayed
            ? "Delayed"
            : startDate && startDate > today
              ? "Not Started"
              : "On Track";

        const linkedSOs = soByProj.get(pid) ?? [];
        const poSet = new Set<string>();
        if (p.po_details && String(p.po_details).trim()) poSet.add(String(p.po_details).trim());
        for (const so of linkedSOs) {
          if (so.purchase_order && String(so.purchase_order).trim()) {
            poSet.add(String(so.purchase_order).trim());
          }
        }

        const soNumSet = new Set<string>();
        if (p.zoho_sales_order_ref && String(p.zoho_sales_order_ref).trim()) {
          soNumSet.add(String(p.zoho_sales_order_ref).trim());
        }
        for (const so of linkedSOs) {
          if (so.sales_order_number && String(so.sales_order_number).trim()) {
            soNumSet.add(String(so.sales_order_number).trim());
          }
        }

        const soStatuses = [
          ...new Set(
            linkedSOs
              .map((so) => String(so.order_status ?? "").trim())
              .filter(Boolean)
          ),
        ].join(", ");

        const soDates = [
          ...new Set(
            linkedSOs
              .map((so) => toDateInput(so.order_date as string | Date | null) || "")
              .filter(Boolean)
          ),
        ].join(", ");

        const soInvoiced = linkedSOs.reduce((acc, so) => acc + Number(so.invoiced_amount ?? 0), 0);
        const invAgg = invByProj.get(pid) ?? { count: 0, netTotal: 0 };
        const orderValue = Math.round(Number(p.budget_inr ?? 0) * 100) / 100;
        const crValue = Math.round(Number(p.cr_value_inr ?? 0) * 100) / 100;
        const invoicedExclGst = Math.round((soInvoiced + invAgg.netTotal) * 100) / 100;
        const remainingBalance = Math.round((orderValue - invoicedExclGst) * 100) / 100;
        const billingPct = orderValue > 0 ? Math.round((invoicedExclGst / orderValue) * 100) : 0;

        const pmNames = new Set<string>();
        const namedPm = p.project_manager_user_id ? userMap.get(String(p.project_manager_user_id)) : "";
        if (namedPm) pmNames.add(namedPm);
        for (const n of teamPmsByProj.get(pid) ?? []) pmNames.add(n);

        const dmName = p.delivery_manager_user_id ? userMap.get(String(p.delivery_manager_user_id)) || "" : "";
        const phase = phaseByProjId.get(pid) || phaseByProjCode.get(code) || "";
        const categoryType = [p.category, p.project_type, p.is_ams ? "AMS" : ""]
          .map((v) => String(v ?? "").trim())
          .filter(Boolean)
          .join(" / ");

        return {
          pid,
          code,
          name: String(p.name ?? ""),
          client: String(p.client_company_name ?? "Internal"),
          statusRaw,
          statusLabel: titleCase(statusRaw),
          scheduleHealth,
          phase: phase ? titleCase(phase) : "",
          categoryType,
          pms: [...pmNames].join(", "),
          dm: dmName,
          poDetails: [...poSet].join(" | "),
          soNumbers: [...soNumSet].join(" | "),
          soStatuses,
          soDates,
          currency: String(p.currency || "INR"),
          orderValue,
          crValue,
          invoicedExclGst,
          remainingBalance,
          billingPct,
          invoicesCount: invAgg.count,
          startDate,
          plannedEnd,
          actualEnd,
          teamSize: teamCountByProj.get(pid) ?? 0,
          poDocs: (poDocsByProj.get(pid) ?? []).join(" | "),
        };
      })
      .filter((r) => {
        if (statusFilter === "all") return true;
        if (statusFilter === "delayed") return r.scheduleHealth === "Delayed";
        if (statusFilter === "closed") return r.scheduleHealth === "Closed";
        return r.statusRaw === statusFilter;
      });

    // ── CSV Format ─────────────────────────────────────────────────
    if (format === "csv") {
      const headers = [
        "Project Code",
        "Project Name",
        "Client",
        "Status",
        "Schedule Health",
        "Phase",
        "Category / Type",
        "Project Manager(s)",
        "Delivery Manager",
        "PO Details / Number",
        "Sales Order Number(s)",
        "Sales Order Status",
        "Sales Order Date",
        "Currency",
        "Order Value (Excl. GST)",
        "CR Value",
        "Invoiced (Excl. GST)",
        "Remaining Balance",
        "Billing %",
        "Invoices Count",
        "Start Date",
        "Planned End Date",
        "Closing / Actual End Date",
        "Active Team Size",
        "Uploaded PO Documents",
      ];
      const lines = [
        headers.join(","),
        ...rows.map((r) =>
          [
            escapeCsv(r.code),
            escapeCsv(r.name),
            escapeCsv(r.client),
            escapeCsv(r.statusLabel),
            escapeCsv(r.scheduleHealth),
            escapeCsv(r.phase),
            escapeCsv(r.categoryType),
            escapeCsv(r.pms),
            escapeCsv(r.dm),
            escapeCsv(r.poDetails),
            escapeCsv(r.soNumbers),
            escapeCsv(r.soStatuses),
            escapeCsv(r.soDates),
            escapeCsv(r.currency),
            r.orderValue.toFixed(2),
            r.crValue.toFixed(2),
            r.invoicedExclGst.toFixed(2),
            r.remainingBalance.toFixed(2),
            `${r.billingPct}%`,
            r.invoicesCount,
            escapeCsv(r.startDate),
            escapeCsv(r.plannedEnd),
            escapeCsv(r.actualEnd),
            r.teamSize,
            escapeCsv(r.poDocs),
          ].join(",")
        ),
      ];
      return new NextResponse(`\uFEFF${lines.join("\r\n")}`, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="projects_master_report_${today}.csv"`,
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

    // Sheet 1: Projects Master Report
    const ws = wb.addWorksheet("Projects Master Report");
    ws.columns = [
      { header: "Project Code", key: "code", width: 15 },
      { header: "Project Name", key: "name", width: 34 },
      { header: "Client", key: "client", width: 24 },
      { header: "Status", key: "status", width: 14 },
      { header: "Schedule Health", key: "health", width: 16 },
      { header: "Phase", key: "phase", width: 16 },
      { header: "Category / Type", key: "category", width: 20 },
      { header: "Project Manager(s)", key: "pms", width: 24 },
      { header: "Delivery Manager", key: "dm", width: 20 },
      { header: "PO Details / Number", key: "po", width: 26 },
      { header: "Sales Order Number(s)", key: "so_num", width: 22 },
      { header: "Sales Order Status", key: "so_status", width: 18 },
      { header: "Sales Order Date", key: "so_date", width: 15 },
      { header: "Currency", key: "currency", width: 10 },
      { header: "Order Value (Excl. GST)", key: "order_val", width: 20 },
      { header: "CR Value", key: "cr_val", width: 16 },
      { header: "Invoiced (Excl. GST)", key: "invoiced", width: 20 },
      { header: "Remaining Balance", key: "balance", width: 20 },
      { header: "Billing %", key: "billing_pct", width: 12 },
      { header: "Invoices Count", key: "inv_count", width: 14 },
      { header: "Start Date", key: "start_date", width: 14 },
      { header: "Planned End Date", key: "planned_end", width: 16 },
      { header: "Closing / Actual End Date", key: "actual_end", width: 22 },
      { header: "Active Team Size", key: "team_size", width: 16 },
      { header: "Uploaded PO Documents", key: "po_docs", width: 34 },
    ];
    styleHeader(ws, "Y");

    let grandOrderVal = 0;
    let grandCrVal = 0;
    let grandInvoiced = 0;
    let grandBalance = 0;

    for (const r of rows) {
      grandOrderVal += r.orderValue;
      grandCrVal += r.crValue;
      grandInvoiced += r.invoicedExclGst;
      grandBalance += r.remainingBalance;

      const row = ws.addRow({
        code: r.code,
        name: r.name,
        client: r.client,
        status: r.statusLabel,
        health: r.scheduleHealth,
        phase: r.phase,
        category: r.categoryType,
        pms: r.pms,
        dm: r.dm,
        po: r.poDetails,
        so_num: r.soNumbers,
        so_status: r.soStatuses,
        so_date: r.soDates,
        currency: r.currency,
        order_val: r.orderValue,
        cr_val: r.crValue,
        invoiced: r.invoicedExclGst,
        balance: r.remainingBalance,
        billing_pct: r.billingPct / 100,
        inv_count: r.invoicesCount,
        start_date: r.startDate,
        planned_end: r.plannedEnd,
        actual_end: r.actualEnd,
        team_size: r.teamSize,
        po_docs: r.poDocs,
      });

      row.getCell("order_val").numFmt = "#,##0.00";
      row.getCell("cr_val").numFmt = "#,##0.00";
      row.getCell("invoiced").numFmt = "#,##0.00";
      row.getCell("balance").numFmt = "#,##0.00";
      row.getCell("billing_pct").numFmt = "0%";

      const fill =
        r.scheduleHealth === "Delayed"
          ? RED
          : r.scheduleHealth === "Closed"
            ? SLATE
            : r.statusRaw === "active"
              ? GREEN
              : r.statusRaw === "on_hold"
                ? AMBER
                : BLUE;
      row.eachCell({ includeEmpty: false }, (cell) => {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fill } };
      });
    }

    const totalRow = ws.addRow({
      code: "TOTAL",
      name: `${rows.length} Projects`,
      order_val: grandOrderVal,
      cr_val: grandCrVal,
      invoiced: grandInvoiced,
      balance: grandBalance,
      billing_pct: grandOrderVal > 0 ? grandInvoiced / grandOrderVal : 0,
    });
    totalRow.font = { bold: true };
    totalRow.getCell("order_val").numFmt = "#,##0.00";
    totalRow.getCell("cr_val").numFmt = "#,##0.00";
    totalRow.getCell("invoiced").numFmt = "#,##0.00";
    totalRow.getCell("balance").numFmt = "#,##0.00";
    totalRow.getCell("billing_pct").numFmt = "0%";

    // Sheet 2: Sales Orders & PO Register
    const allowedProjectIds = new Set(rows.map((r) => r.pid));
    const visibleSalesOrders = isAdminOrFinance
      ? salesOrders
      : salesOrders.filter((so) => allowedProjectIds.has(String(so.project_id ?? "")));

    const wsSo = wb.addWorksheet("Sales Orders & POs");
    wsSo.columns = [
      { header: "Sales Order #", key: "so_num", width: 20 },
      { header: "PO Number", key: "po", width: 24 },
      { header: "Linked Project Code", key: "proj_code", width: 18 },
      { header: "Linked Project Name", key: "proj_name", width: 32 },
      { header: "Customer", key: "customer", width: 26 },
      { header: "Order Status", key: "order_status", width: 16 },
      { header: "Invoiced Status", key: "inv_status", width: 18 },
      { header: "Order Date", key: "order_date", width: 14 },
      { header: "Currency", key: "currency", width: 10 },
      { header: "Order Amount", key: "amount", width: 18 },
      { header: "Invoiced Amount", key: "invoiced", width: 18 },
      { header: "Balance Amount", key: "balance", width: 18 },
      { header: "Description", key: "desc", width: 36 },
    ];
    styleHeader(wsSo, "M");

    for (const so of visibleSalesOrders) {
      const r = wsSo.addRow({
        so_num: String(so.sales_order_number ?? ""),
        po: String(so.purchase_order ?? ""),
        proj_code: String(so.linked_project_code ?? ""),
        proj_name: String(so.linked_project_name ?? ""),
        customer: String(so.customer_name ?? ""),
        order_status: String(so.order_status ?? ""),
        inv_status: String(so.invoiced_status ?? ""),
        order_date: toDateInput(so.order_date as string | Date | null) || "",
        currency: String(so.currency || "INR"),
        amount: Number(so.amount ?? 0),
        invoiced: Number(so.invoiced_amount ?? 0),
        balance: Number(so.balance_amount ?? 0),
        desc: String(so.description ?? so.product_name ?? ""),
      });
      r.getCell("amount").numFmt = "#,##0.00";
      r.getCell("invoiced").numFmt = "#,##0.00";
      r.getCell("balance").numFmt = "#,##0.00";
    }

    // Sheet 3: Summary by Status
    const wsSummary = wb.addWorksheet("Summary by Status");
    wsSummary.columns = [
      { header: "Project Status", key: "status", width: 20 },
      { header: "Projects Count", key: "count", width: 16 },
      { header: "Total Order Value (Excl. GST)", key: "order_val", width: 26 },
      { header: "Total Invoiced (Excl. GST)", key: "invoiced", width: 24 },
      { header: "Total Remaining Balance", key: "balance", width: 24 },
    ];
    styleHeader(wsSummary, "E");

    const byStatus = new Map<
      string,
      { count: number; orderVal: number; invoiced: number; balance: number }
    >();
    for (const r of rows) {
      const cur = byStatus.get(r.statusLabel) ?? { count: 0, orderVal: 0, invoiced: 0, balance: 0 };
      cur.count += 1;
      cur.orderVal += r.orderValue;
      cur.invoiced += r.invoicedExclGst;
      cur.balance += r.remainingBalance;
      byStatus.set(r.statusLabel, cur);
    }

    for (const [st, agg] of byStatus.entries()) {
      const r = wsSummary.addRow({
        status: st,
        count: agg.count,
        order_val: agg.orderVal,
        invoiced: agg.invoiced,
        balance: agg.balance,
      });
      r.getCell("order_val").numFmt = "#,##0.00";
      r.getCell("invoiced").numFmt = "#,##0.00";
      r.getCell("balance").numFmt = "#,##0.00";
    }

    const buf = await wb.xlsx.writeBuffer();
    return new NextResponse(buf as ArrayBuffer, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="projects_master_report_${today}.xlsx"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return serverError("reports.projects.export", error);
  }
}
