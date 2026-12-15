import { identityDb, itsmDb, projectDb } from "@/lib/db";
import type { SessionPayload } from "@/lib/auth";
import { toDateInput } from "@/lib/dates";
import { todayIST } from "@/lib/allocations";
import type { AiScope } from "@/lib/ai-guardrails";

const SENSITIVE_TABLES = new Set([
  "user_sessions",
  "login_audit",
  "auth_otps",
  "otp_codes",
  "employee_salaries",
  "salary_audit_logs",
  "password_reset_tokens",
  "magic_links",
]);

const SENSITIVE_COLUMN_RE =
  /(password|hash|secret|token|jti|cookie|otp|api_key|raw_payload|salary|ctc|bank|ifsc|pan|aadhaar|passport|uan|ip_address)/i;

const DAILY_HOURS = 8;

function round2(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

export interface ResolvedAiScope {
  scope: AiScope;
  roleLabel: string;
  isAdmin: boolean;
  isFinance: boolean;
  isPm: boolean;
}

export async function resolveAiScope(session: SessionPayload): Promise<ResolvedAiScope> {
  const additional = session.additionalRoles ?? [];
  const isAdmin = session.role === "admin" || additional.includes("admin");
  if (isAdmin) {
    return { scope: "admin", roleLabel: "Administrator", isAdmin: true, isFinance: false, isPm: false };
  }

  const isFinance = session.role === "finance" || additional.includes("finance");
  if (isFinance) {
    return { scope: "finance", roleLabel: "Finance & Accounts", isAdmin: false, isFinance: true, isPm: false };
  }

  const hasPmRole = session.role === "pm" || additional.includes("pm");
  let managesAnyProject = false;
  if (!hasPmRole) {
    const managed = await projectDb("projects")
      .where("project_manager_user_id", session.userId)
      .first("id")
      .catch(() => null);
    if (managed) {
      managesAnyProject = true;
    } else {
      const teamPm = await projectDb("project_team_members")
        .where("user_id", session.userId)
        .andWhere(function () {
          this.where("is_active", true).orWhereNull("is_active");
        })
        .whereRaw("lower(role_in_project) IN ('pm', 'project_manager')")
        .first("id")
        .catch(() => null);
      managesAnyProject = Boolean(teamPm);
    }
  }

  if (hasPmRole || managesAnyProject) {
    return { scope: "pm", roleLabel: "Project Manager", isAdmin: false, isFinance: false, isPm: true };
  }

  const labelMap: Record<string, string> = {
    client: "Client",
    sales: "Sales",
    agent: "Support Agent",
    member: "Team Member",
  };
  return {
    scope: "member",
    roleLabel: labelMap[session.role] || "Team Member",
    isAdmin: false,
    isFinance: false,
    isPm: false,
  };
}

async function loadSanitizedDatabaseSchema(): Promise<Record<string, Record<string, string[]>>> {
  const databases: Array<{ name: string; db: typeof projectDb }> = [
    { name: "project_db", db: projectDb },
    { name: "itsm_db", db: itsmDb },
    { name: "identity_db", db: identityDb },
  ];

  const schema: Record<string, Record<string, string[]>> = {};

  await Promise.all(
    databases.map(async ({ name, db }) => {
      try {
        const cols = await db("information_schema.columns")
          .where("table_schema", "public")
          .select("table_name", "column_name", "data_type")
          .orderBy(["table_name", "ordinal_position"]);

        const tables: Record<string, string[]> = {};
        for (const c of cols) {
          const tbl = String(c.table_name ?? "");
          const col = String(c.column_name ?? "");
          if (!tbl || !col) continue;
          if (SENSITIVE_TABLES.has(tbl.toLowerCase())) continue;
          if (SENSITIVE_COLUMN_RE.test(col)) continue;
          if (!tables[tbl]) tables[tbl] = [];
          tables[tbl].push(`${col} (${String(c.data_type ?? "")})`);
        }
        schema[name] = tables;
      } catch (err) {
        console.error(`[ai-context] Schema read failed for ${name}:`, err);
        schema[name] = {};
      }
    })
  );

  return schema;
}

/**
 * Loads strictly read-only, RBAC-scoped context JSON for the Gemini assistant.
 * Uses `select("*")` on project tables so missing optional migration columns
 * never cause a query to silently fail and return empty results.
 * Never queries or includes credentials, tokens, or individual confidential salaries.
 */
export async function buildRbacedAiContext(
  session: SessionPayload,
  userMessage: string
): Promise<{ resolved: ResolvedAiScope; contextJson: string }> {
  const resolved = await resolveAiScope(session);
  const { scope } = resolved;
  const today = todayIST();
  const msgLower = userMessage.toLowerCase();

  const wantsSchema =
    scope === "admin" &&
    /\b(schema|table|tables|column|columns|database|db|erd|field|fields|structure|relations?)\b/i.test(
      userMessage
    );

  // 1. Load projects & team rows using select("*") so optional columns never break the query
  const [rawProjects, rawTeamRows] = await Promise.all([
    projectDb("projects")
      .select("*")
      .orderBy("code", "asc")
      .catch((err) => {
        console.error("[ai-context] Failed to load projects:", err);
        return [] as Record<string, unknown>[];
      }),
    projectDb("project_team_members")
      .select("*")
      .catch((err) => {
        console.error("[ai-context] Failed to load project_team_members:", err);
        return [] as Record<string, unknown>[];
      }),
  ]);

  const allProjects = rawProjects.filter(
    (p) => !p.scrapped_at && String(p.status ?? "").toLowerCase() !== "scrapped"
  );
  const allTeamRows = rawTeamRows.filter((t) => t.is_active !== false);

  // Identify which projects this user is allowed to see & which they manage
  const userAllocatedProjectIds = new Set<string>();
  const userManagedProjectIds = new Set<string>();

  for (const p of allProjects) {
    const pid = String(p.id);
    if (
      String(p.project_manager_user_id ?? "") === session.userId ||
      String(p.delivery_manager_user_id ?? "") === session.userId
    ) {
      userManagedProjectIds.add(pid);
      userAllocatedProjectIds.add(pid);
    }
  }
  for (const t of allTeamRows) {
    if (String(t.user_id ?? "") !== session.userId) continue;
    const pid = String(t.project_id ?? "");
    userAllocatedProjectIds.add(pid);
    const r = String(t.role_in_project ?? "").toLowerCase();
    if (r === "pm" || r === "project_manager") {
      userManagedProjectIds.add(pid);
    }
  }

  const visibleProjects =
    scope === "admin" || scope === "finance"
      ? allProjects
      : allProjects.filter((p) => userAllocatedProjectIds.has(String(p.id)));

  const visibleProjectIds = visibleProjects.map((p) => String(p.id));
  const visibleProjectIdSet = new Set(visibleProjectIds);

  // Detect any specific projects mentioned in the user's message (by code or name)
  const mentionedProjectIds = new Set<string>();
  for (const p of visibleProjects) {
    const code = String(p.code ?? "").toLowerCase();
    const name = String(p.name ?? "").toLowerCase();
    if ((code && msgLower.includes(code)) || (name.length >= 4 && msgLower.includes(name))) {
      mentionedProjectIds.add(String(p.id));
    }
  }

  const canSeeAnyFinancials = scope === "admin" || scope === "finance" || scope === "pm";
  const canSeeCosting = scope === "admin" || scope === "pm";

  // 2. Load financial / billing / costing aggregates only if authorized
  const [invoices, salesOrders, costItems, timesheetRows, myTickets] = await Promise.all([
    canSeeAnyFinancials && visibleProjectIds.length > 0
      ? projectDb("invoices")
          .whereIn("project_id", visibleProjectIds)
          .select("*")
          .orderBy("issue_date", "desc")
          .limit(200)
          .catch((err) => {
            console.error("[ai-context] Failed to load invoices:", err);
            return [] as Record<string, unknown>[];
          })
      : Promise.resolve([] as Record<string, unknown>[]),
    canSeeAnyFinancials && visibleProjectIds.length > 0
      ? projectDb("sales_orders")
          .whereIn("project_id", visibleProjectIds)
          .select("*")
          .catch((err) => {
            console.error("[ai-context] Failed to load sales_orders:", err);
            return [] as Record<string, unknown>[];
          })
      : Promise.resolve([] as Record<string, unknown>[]),
    canSeeCosting && visibleProjectIds.length > 0
      ? projectDb("project_cost_items")
          .whereIn("project_id", visibleProjectIds)
          .select("*")
          .catch(() => [] as Record<string, unknown>[])
      : Promise.resolve([] as Record<string, unknown>[]),
    canSeeCosting && visibleProjectIds.length > 0
      ? projectDb("timesheets")
          .whereIn("project_id", visibleProjectIds)
          .select("project_id", "user_id", "hours_logged", "status")
          .catch(() => [] as Record<string, unknown>[])
      : Promise.resolve([] as Record<string, unknown>[]),
    itsmDb("tickets")
      .where(function () {
        if (scope === "admin") return;
        this.where("assignee_id", session.userId).orWhere("reporter_id", session.userId);
      })
      .whereNotIn("status", ["closed", "resolved", "cancelled"])
      .select("ticket_number", "title", "priority", "status", "project_code")
      .orderBy("created_at", "desc")
      .limit(20)
      .catch(() => [] as Record<string, unknown>[]),
  ]);

  // Index invoices per project (excluding cancelled)
  const activeInvoices = invoices.filter(
    (i) => String(i.status ?? "").toLowerCase() !== "cancelled"
  );
  const invAggByProj = new Map<string, { count: number; netInvoiced: number; paidTotal: number }>();
  for (const inv of activeInvoices) {
    const pid = String(inv.project_id ?? "");
    const cur = invAggByProj.get(pid) ?? { count: 0, netInvoiced: 0, paidTotal: 0 };
    cur.count += 1;
    cur.netInvoiced += Number(inv.amount_inr ?? 0);
    if (String(inv.status ?? "").toLowerCase() === "paid") {
      cur.paidTotal += Number(inv.total_amount_inr ?? 0);
    }
    invAggByProj.set(pid, cur);
  }

  const soAggByProj = new Map<string, { soNums: string[]; poNums: string[]; soInvoiced: number; soAmount: number }>();
  for (const so of salesOrders) {
    const pid = String(so.project_id ?? "");
    const cur = soAggByProj.get(pid) ?? { soNums: [], poNums: [], soInvoiced: 0, soAmount: 0 };
    if (so.sales_order_number && !cur.soNums.includes(String(so.sales_order_number))) {
      cur.soNums.push(String(so.sales_order_number));
    }
    if (so.purchase_order && !cur.poNums.includes(String(so.purchase_order))) {
      cur.poNums.push(String(so.purchase_order));
    }
    cur.soAmount += Number(so.amount ?? 0);
    cur.soInvoiced += Number(so.invoiced_amount ?? 0);
    soAggByProj.set(pid, cur);
  }

  const teamByProj = new Map<string, Record<string, unknown>[]>();
  const memberDailyCost = new Map<string, number>();
  for (const t of allTeamRows) {
    const pid = String(t.project_id ?? "");
    if (!visibleProjectIdSet.has(pid)) continue;
    const list = teamByProj.get(pid) ?? [];
    list.push(t);
    teamByProj.set(pid, list);
    const uid = String(t.user_id ?? "");
    if (uid) {
      const rate =
        t.custom_daily_cost_inr !== null && t.custom_daily_cost_inr !== undefined
          ? Number(t.custom_daily_cost_inr)
          : Number(t.daily_cost_inr ?? 0);
      if (rate > 0) memberDailyCost.set(`${pid}:${uid}`, rate);
    }
  }

  const nonManpowerByProj = new Map<string, { planned: number; actual: number }>();
  for (const ci of costItems) {
    const pid = String(ci.project_id ?? "");
    const cur = nonManpowerByProj.get(pid) ?? { planned: 0, actual: 0 };
    cur.planned += Number(ci.planned_amount_inr ?? 0);
    cur.actual += Number(ci.actual_amount_inr ?? 0);
    nonManpowerByProj.set(pid, cur);
  }

  const hoursByProj = new Map<string, number>();
  const actualManpowerByProj = new Map<string, number>();
  for (const ts of timesheetRows) {
    const st = String(ts.status ?? "").toLowerCase();
    if (st === "rejected" || st === "draft") continue;
    const pid = String(ts.project_id ?? "");
    const uid = String(ts.user_id ?? "");
    const hrs = Number(ts.hours_logged ?? 0);
    if (!Number.isFinite(hrs) || hrs <= 0) continue;
    hoursByProj.set(pid, round2((hoursByProj.get(pid) ?? 0) + hrs));
    const dailyRate = memberDailyCost.get(`${pid}:${uid}`) ?? 0;
    if (dailyRate > 0) {
      const cost = (hrs / DAILY_HOURS) * dailyRate;
      actualManpowerByProj.set(pid, round2((actualManpowerByProj.get(pid) ?? 0) + cost));
    }
  }

  // Build project summaries strictly obeying RBAC
  const projectSummaries = visibleProjects.map((p) => {
    const pid = String(p.id);
    const status = String(p.status ?? "active");
    const plannedEnd = toDateInput(p.planned_end_date as string | Date | null) || null;
    const actualEnd = toDateInput(p.actual_end_date as string | Date | null) || null;
    const startDate = toDateInput(p.start_date as string | Date | null) || null;
    const isClosed = ["closed", "completed", "cancelled", "scrapped"].includes(status.toLowerCase());
    const isDelayed = !isClosed && Boolean(plannedEnd && plannedEnd < today);
    const team = teamByProj.get(pid) ?? [];

    const base: Record<string, unknown> = {
      code: String(p.code ?? ""),
      name: String(p.name ?? ""),
      client: String(p.client_company_name ?? "Internal"),
      status,
      scheduleHealth: isClosed ? "Closed" : isDelayed ? "Delayed" : "On Track",
      startDate,
      plannedEndDate: plannedEnd,
      actualEndDate: actualEnd,
      teamSize: team.length,
    };

    const canSeeThisProjectFinancials =
      scope === "admin" || scope === "finance" || (scope === "pm" && userManagedProjectIds.has(pid));
    const canSeeThisProjectCosting =
      scope === "admin" || (scope === "pm" && userManagedProjectIds.has(pid));

    if (canSeeThisProjectFinancials) {
      const soAgg = soAggByProj.get(pid) ?? { soNums: [], poNums: [], soInvoiced: 0, soAmount: 0 };
      const invAgg = invAggByProj.get(pid) ?? { count: 0, netInvoiced: 0, paidTotal: 0 };
      const orderValue = round2(Number(p.budget_inr ?? soAgg.soAmount ?? 0));
      const invoicedExclGst = round2(
        Math.max(Number(p.invoiced_amount ?? 0), soAgg.soInvoiced + invAgg.netInvoiced)
      );
      const remainingBalance = round2(orderValue - invoicedExclGst);

      base.poDetails = p.po_details || soAgg.poNums.join(", ") || null;
      base.salesOrderRef = p.zoho_sales_order_ref || soAgg.soNums.join(", ") || null;
      base.orderValueExclGst = orderValue;
      base.crValue = round2(Number(p.cr_value_inr ?? 0));
      base.invoicedExclGst = invoicedExclGst;
      base.remainingBalance = remainingBalance;
      base.invoicesCount = invAgg.count;
    }

    if (canSeeThisProjectCosting) {
      const orderValue = Number(base.orderValueExclGst ?? 0);
      const targetMarginPct =
        p.target_margin_percent !== null && p.target_margin_percent !== undefined
          ? Number(p.target_margin_percent)
          : null;
      const targetCost =
        targetMarginPct !== null ? round2(orderValue * (1 - targetMarginPct / 100)) : null;
      const manpowerPlanned = team.reduce((acc, m) => acc + Number(m.planned_cost_inr ?? 0), 0);
      const nonMan = nonManpowerByProj.get(pid) ?? { planned: 0, actual: 0 };
      const plannedCost = round2(manpowerPlanned + nonMan.planned);
      const actualCost = round2((actualManpowerByProj.get(pid) ?? 0) + nonMan.actual);
      const plannedMargin = round2(orderValue - plannedCost);
      const plannedMarginPct = orderValue > 0 ? round2((plannedMargin / orderValue) * 100) : null;
      const actualMargin = round2(orderValue - actualCost);
      const actualMarginPct = orderValue > 0 ? round2((actualMargin / orderValue) * 100) : null;

      base.targetMarginPct = targetMarginPct;
      base.targetCostInr = targetCost;
      base.plannedCostInr = plannedCost;
      base.actualCostInr = actualCost;
      base.plannedMarginInr = plannedMargin;
      base.plannedMarginPct = plannedMarginPct;
      base.actualMarginInr = actualMargin;
      base.actualMarginPct = actualMarginPct;
      base.loggedHours = hoursByProj.get(pid) ?? 0;

      // Include team allocation breakdown for mentioned projects or projects over target cost / low margin
      const needsTeamBreakdown =
        mentionedProjectIds.has(pid) ||
        (targetCost !== null && plannedCost > targetCost) ||
        (plannedMarginPct !== null && plannedMarginPct < 20) ||
        visibleProjects.length <= 10;

      if (needsTeamBreakdown && team.length > 0) {
        base.teamAllocations = team.slice(0, 20).map((m) => ({
          member: String(m.user_name || "Resource"),
          role: String(m.role_in_project || "Member"),
          allocationPct: Number(m.allocation_percent ?? 0),
          plannedDays: Number(m.planned_days ?? 0),
          plannedCostInr: round2(Number(m.planned_cost_inr ?? 0)),
          startDate: toDateInput(m.start_date as string | Date | null) || null,
          endDate: toDateInput(m.end_date as string | Date | null) || null,
        }));
      }
    }

    if (scope === "member") {
      const myAlloc = team.find((m) => String(m.user_id ?? "") === session.userId);
      if (myAlloc) {
        base.myRole = String(myAlloc.role_in_project || "Member");
        base.myAllocationPct = Number(myAlloc.allocation_percent ?? 0);
      }
    }

    return { pid, base };
  });

  // Sort: mentioned projects first, then by order value desc so top projects are never truncated
  projectSummaries.sort((a, b) => {
    const aM = mentionedProjectIds.has(a.pid) ? 1 : 0;
    const bM = mentionedProjectIds.has(b.pid) ? 1 : 0;
    if (aM !== bM) return bM - aM;
    return Number(b.base.orderValueExclGst ?? 0) - Number(a.base.orderValueExclGst ?? 0);
  });

  const allSummaries = projectSummaries.map((x) => x.base);

  // Portfolio-level KPI totals (computed over ALL accessible projects, not just the sliced list)
  const payload: Record<string, unknown> = {
    asOfDate: today,
    userScope: scope,
    totalAccessibleProjects: allSummaries.length,
    projects: allSummaries.slice(0, 120),
  };

  if (scope === "admin" || scope === "finance" || scope === "pm") {
    const financialProjects = allSummaries.filter((p) => p.orderValueExclGst !== undefined);
    const totalOrderValue = round2(
      financialProjects.reduce((acc, p) => acc + Number(p.orderValueExclGst ?? 0), 0)
    );
    const totalInvoiced = round2(
      financialProjects.reduce((acc, p) => acc + Number(p.invoicedExclGst ?? 0), 0)
    );
    const totalRemaining = round2(
      financialProjects.reduce((acc, p) => acc + Number(p.remainingBalance ?? 0), 0)
    );
    const portfolioSummary: Record<string, unknown> = {
      totalOrderValueExclGst: totalOrderValue,
      totalInvoicedExclGst: totalInvoiced,
      totalRemainingBalance: totalRemaining,
      delayedProjectsCount: allSummaries.filter((p) => p.scheduleHealth === "Delayed").length,
      closedProjectsCount: allSummaries.filter((p) => p.scheduleHealth === "Closed").length,
      activeProjectsCount: allSummaries.filter((p) => String(p.status ?? "").toLowerCase() === "active").length,
    };

    if (canSeeCosting) {
      const totalPlannedCost = round2(
        financialProjects.reduce((acc, p) => acc + Number(p.plannedCostInr ?? 0), 0)
      );
      const totalActualCost = round2(
        financialProjects.reduce((acc, p) => acc + Number(p.actualCostInr ?? 0), 0)
      );
      portfolioSummary.totalPlannedCostInr = totalPlannedCost;
      portfolioSummary.totalActualCostInr = totalActualCost;
      portfolioSummary.totalPlannedMarginInr = round2(totalOrderValue - totalPlannedCost);
      portfolioSummary.totalActualMarginInr = round2(totalOrderValue - totalActualCost);
      portfolioSummary.avgPlannedMarginPct =
        totalOrderValue > 0 ? round2(((totalOrderValue - totalPlannedCost) / totalOrderValue) * 100) : 0;
      portfolioSummary.avgActualMarginPct =
        totalOrderValue > 0 ? round2(((totalOrderValue - totalActualCost) / totalOrderValue) * 100) : 0;
    }

    payload.portfolioSummary = portfolioSummary;

    const relevantInvoices =
      mentionedProjectIds.size > 0
        ? activeInvoices.filter((i) => mentionedProjectIds.has(String(i.project_id ?? "")))
        : activeInvoices.slice(0, 30);
    const projCodeById = new Map(visibleProjects.map((p) => [String(p.id), String(p.code ?? "")]));
    payload.recentInvoices = relevantInvoices.map((i) => ({
      invoiceNumber: String(i.invoice_number ?? ""),
      projectCode: projCodeById.get(String(i.project_id ?? "")) || "",
      client: String(i.client_name ?? ""),
      taxableExclGst: round2(Number(i.amount_inr ?? 0)),
      gst: round2(Number(i.tax_amount_inr ?? 0)),
      totalIncGst: round2(Number(i.total_amount_inr ?? 0)),
      status: String(i.status ?? ""),
      issueDate: toDateInput(i.issue_date as string | Date | null) || null,
      dueDate: toDateInput(i.due_date as string | Date | null) || null,
    }));
  }

  if (myTickets.length > 0) {
    payload.openTickets = myTickets.map((t) => ({
      ticketNumber: String(t.ticket_number ?? ""),
      title: String(t.title ?? ""),
      priority: String(t.priority ?? ""),
      status: String(t.status ?? ""),
      projectCode: t.project_code ? String(t.project_code) : null,
    }));
  }

  if (wantsSchema) {
    payload.databaseSchemaReadOnly = await loadSanitizedDatabaseSchema();
  }

  return {
    resolved,
    contextJson: JSON.stringify(payload),
  };
}
