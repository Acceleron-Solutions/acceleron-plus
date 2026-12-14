"use client";

import React, { useState, useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { Project, WBSItem, Milestone, Risk, GovernanceReview, Ticket, User, AppRole, Sprint, Requirement, RequirementFolder, TestCase, TestSuite } from "@/lib/types";
import { Card } from "@/components/ui/Card";
import { ColorBadge, Badge } from "@/components/ui/Badge";
import { Tabs, SegmentedControl } from "@/components/ui/Tabs";
import { DataTable, type Column } from "@/components/ui/Table";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { Input } from "@/components/ui/Input";
import {
  formatDate, formatStatus, formatCurrency,
  projectStatusColor, milestoneStatusColor, riskStatusColor, impactColor, ticketStatusColor, priorityColor,
  ticketTypeColor, ticketTypeDotColor, cn, cleanProjectName, cleanProjectDesc,
} from "@/lib/utils";
import { toDateInput, todayISO } from "@/lib/dates";
import { withBase } from "@/lib/base-path";
import { phaseColorClass } from "../ProjectListClient";
import { DocumentsTab } from "./DocumentsTab";
import { FinancialsTab } from "./FinancialsTab";
import { TimesheetsTab } from "./TimesheetsTab";
import { GovernanceTab } from "./GovernanceTab";
import { InvoicesTab } from "./InvoicesTab";
import { NotificationsTab } from "./NotificationsTab";
import { WBSCommentsModal } from "./WBSCommentsModal";
import { ScopeAndSolutionModals } from "./ScopeAndSolutionModals";
import { WBSEditorTab, MilestonesEditorTab } from "./PlanEditors";
import { GanttEditor } from "./GanttEditor";
import { SprintPlanningBoard } from "./SprintPlanningBoard";
import { TaskKanbanBoard } from "./TaskKanbanBoard";
import { RequirementsTab } from "./RequirementsTab";
import { TestCasesTab } from "./TestCasesTab";
import { TraceabilityTab } from "./TraceabilityTab";
import { ExportMenu } from "./ExportMenu";
import { TeamTab } from "./TeamTab";
import { ClientAccessTab } from "./ClientAccessTab";
import { ChangeRequestsTab } from "./ChangeRequestsTab";
import type { PreDeliveryStages, LifecycleStatus } from "@/lib/lifecycle";

const PHASES = [
  "Discovery",
  "Design",
  "Build",
  "Execution",
  "Testing",
  "UAT",
  "Go-Live",
  "Hypercare",
  "Support",
  "Closure",
];

interface Props {
  project: Project;
  wbsItems: WBSItem[];
  milestones: Milestone[];
  risks: Risk[];
  reviews: GovernanceReview[];
  tickets?: Ticket[];
  sprints?: Sprint[];
  requirements?: Requirement[];
  reqFolders?: RequirementFolder[];
  testCases?: TestCase[];
  testSuites?: TestSuite[];
  userRole?: AppRole;
  /** Steps 1 and 2 of the lifecycle banner, read from the lead and its estimates. */
  preDelivery?: PreDeliveryStages;
  /** Everyone who is PM: the named PM plus PMs on the team. */
  projectManagers?: string[];
  permissions?: {
    canReschedule: boolean;
    canCreatePlan: boolean;
    canEditPlan: boolean;
    canUpdateProgress: boolean;
    canExportFinancials: boolean;
    /** Budget, Financials and Invoices — the project's named PM and admins only. */
    canViewFinancials: boolean;
    canManageInvoices: boolean;
    canChangeProjectManager: boolean;
    summary: string;
  };
}

export function ProjectDetailClient({
  project: initialProject,
  wbsItems,
  milestones,
  risks,
  reviews,
  tickets: initialTickets = [],
  sprints: initialSprints = [],
  requirements = [],
  reqFolders = [],
  testCases = [],
  testSuites = [],
  userRole = "member",
  preDelivery,
  projectManagers = [],
  permissions = {
    canReschedule: false,
    canCreatePlan: false,
    canEditPlan: false,
    canUpdateProgress: false,
    canExportFinancials: false,
    canViewFinancials: false,
    canManageInvoices: false,
    canChangeProjectManager: false,
    summary: "",
  },
}: Props) {
  const router = useRouter();
  const [scrapNotice, setScrapNotice] = useState("");

  const [project, setProject] = useState<Project>(initialProject);
  const [tickets, setTickets] = useState<Ticket[]>(initialTickets);
  const [localWbsItems, setLocalWbsItems] = useState<WBSItem[]>(wbsItems);
  const [sprints, setSprints] = useState<Sprint[]>(initialSprints);
  const [currentPhase, setCurrentPhase] = useState(project.currentPhase || "Discovery");
  const [isUpdatingPhase, setIsUpdatingPhase] = useState(false);
  const [phaseSyncSuccess, setPhaseSyncSuccess] = useState(false);
  const [isUpdatingStatus, setIsUpdatingStatus] = useState(false);
  const [showCloseModal, setShowCloseModal] = useState(false);
  const [closeActualEndDate, setCloseActualEndDate] = useState(() =>
    toDateInput(initialProject.actualEndDate) || todayISO()
  );

  // Sync state whenever props update from server component revalidation
  useEffect(() => {
    setProject(initialProject);
    setCurrentPhase(initialProject.currentPhase || "Discovery");
  }, [initialProject]);

  useEffect(() => {
    setLocalWbsItems(wbsItems);
  }, [wbsItems]);

  useEffect(() => {
    setTickets(initialTickets);
  }, [initialTickets]);

  useEffect(() => {
    setSprints(initialSprints);
  }, [initialSprints]);

  // WBS Comments Modal state
  const [activeCommentWbsItem, setActiveCommentWbsItem] = useState<WBSItem | null>(null);

  // Tab grouping & selection
  const [activeGroup, setActiveGroup] = useState<string>("all");
  const [selectedTab, setSelectedTab] = useState<string | undefined>(undefined);

  // Scope & Solution Approach Modal states
  const [isScopeModalOpen, setIsScopeModalOpen] = useState(false);
  const [isSolutionModalOpen, setIsSolutionModalOpen] = useState(false);

  // Editing the plan is a PM/admin action; everyone else sees it read-only.
  // Resolved on the server from the global role AND the project team row.
  const canManage = permissions.canEditPlan;


  // Quick Phase Change handler with ITSM sync
  const handlePhaseChange = async (newPhase: string) => {
    if (newPhase === currentPhase) return;
    setIsUpdatingPhase(true);
    setPhaseSyncSuccess(false);

    try {
      const res = await fetch(`/api/pmt/projects/${project.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPhase: newPhase }),
      });

      if (res.ok) {
        const data = await res.json();
        setCurrentPhase(newPhase);
        if (data.project) setProject(data.project);

        // Also update local tickets to reflect the new phase
        setTickets((prev) =>
          prev.map((t) => ({ ...t, projectPhase: newPhase }))
        );

        setPhaseSyncSuccess(true);
        setTimeout(() => setPhaseSyncSuccess(false), 4000);
      } else {
        alert("Failed to update phase. Please try again.");
      }
    } catch (err) {
      console.error("Phase change error:", err);
      alert("Failed to update phase due to network error.");
    } finally {
      setIsUpdatingPhase(false);
    }
  };

  const PROJECT_STATUSES = [
    { value: "initiated", label: "Initiated" },
    { value: "planning", label: "Planning" },
    { value: "active", label: "Active" },
    { value: "on_hold", label: "On Hold" },
    { value: "closed", label: "Closed" },
    { value: "cancelled", label: "Cancelled" },
  ] as const;

  const submitStatusChange = async (newStatus: string, actualEndDate?: string) => {
    setIsUpdatingStatus(true);
    try {
      const payload: Record<string, unknown> = { status: newStatus };
      if (newStatus === "closed" && actualEndDate) {
        payload.actualEndDate = actualEndDate;
      }
      const res = await fetch(`/api/pmt/projects/${project.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.project) {
          setProject(data.project);
        } else {
          setProject((prev) => ({
            ...prev,
            status: newStatus as Project["status"],
            ...(newStatus === "closed" && actualEndDate ? { actualEndDate } : {}),
          }));
        }
        setShowCloseModal(false);
      } else {
        const err = await res.json().catch(() => ({}));
        alert(err.error || "Failed to update status. Please try again.");
      }
    } catch (err) {
      console.error("Status change error:", err);
      alert("Failed to update status due to network error.");
    } finally {
      setIsUpdatingStatus(false);
    }
  };

  const handleStatusChange = async (newStatus: string) => {
    if (newStatus === project.status) return;
    if (newStatus === "closed") {
      setCloseActualEndDate(toDateInput(project.actualEndDate) || todayISO());
      setShowCloseModal(true);
      return;
    }
    await submitStatusChange(newStatus);
  };


  // Invoices and Financials are money: they are not rendered at all for
  // anyone but the project's named PM and admins (and their APIs 403).
  const ALL_TABS = [
    // 1. Planning & Scope
    { id: "requirements",  label: "Requirements",          count: requirements.length, group: "planning" },
    { id: "wbs",           label: "WBS Deliverables",      count: localWbsItems.length, group: "planning" },
    { id: "gantt",         label: "Gantt Timeline",       count: undefined, group: "planning" },
    { id: "milestones",    label: "Milestones",            count: milestones.length, group: "planning" },
    { id: "change_requests", label: "Change Requests",     count: undefined, group: "planning" },
    // 2. Resourcing
    { id: "team",          label: "Team & Resources",      count: undefined, group: "planning" },
    // 3. Execution (Agile)
    { id: "sprints",       label: "Sprint Planning",       count: sprints.length, group: "execution" },
    { id: "board",         label: "Sprint Board",          count: undefined, group: "execution" },
    { id: "timesheets",    label: "Timesheets",            count: undefined, group: "execution" },
    // 4. Quality & Tracking
    { id: "tests",         label: "Test Cases",            count: testCases.length, group: "quality" },
    { id: "traceability",  label: "Traceability Matrix",   count: undefined, group: "quality" },
    { id: "tickets",       label: "Linked ITSM Tickets",  count: tickets.length, group: "quality", disabled: true, title: "Go to the ITSM portal to view and manage tickets" },
    { id: "risks",         label: "Risks & Issues",        count: risks.length, group: "quality" },
    // 5. Governance & Docs
    { id: "governance",    label: "Stage-Gates",           count: reviews.length, group: "governance" },
    { id: "documents",     label: "Docs & Files",          count: undefined, group: "governance" },
    // 6. Financials
    { id: "financials",    label: "Financials",            count: undefined, finance: true, group: "financials" },
    { id: "invoices",      label: "Invoices",              count: undefined, finance: true, group: "financials" },
    // 7. External Facing
    { id: "client_access", label: "Client Access",         count: undefined, group: "governance" },
    { id: "notifications", label: "Notifications Sent",    count: undefined, group: "governance" },
  ];

  const tabs = ALL_TABS
    .filter((tab) => !tab.finance || permissions.canViewFinancials)
    .filter((tab) => activeGroup === "all" || tab.group === activeGroup)
    .map((tab) => ({ id: tab.id, label: tab.label, count: tab.count, disabled: tab.disabled, title: tab.title }));

  // Lifecycle steps. 1 and 2 come from the lead and its estimates (see
  // lib/lifecycle.ts); nothing here asserts a stage that did not happen.
  const lifecycleSteps: {
    id: string;
    title: string;
    status: LifecycleStatus;
    desc: string;
    detail?: string;
    href?: string;
  }[] = [
    { id: "wbs", title: "1. WBS & Scope", status: "active", desc: `${wbsItems.length} Deliverable Work Packages` },
    { id: "execution", title: "2. Execution & Timesheets", status: "active", desc: "Time Logging & Sprint Burndown" },
    { id: "governance", title: "3. Stage-Gate Audits", status: "active", desc: `${reviews.length} Compliance Reviews` },
    { id: "billing", title: "4. Billing & Closure", status: "active", desc: "Tax Invoices & Client Sign-off" },
  ];

  return (
    <div className="space-y-6 pb-24">
      {/* Breadcrumb */}
      <div className="flex items-center justify-between text-sm">
        <div className="flex items-center gap-2">
          <Link href="/pmt" className="text-navy-500 hover:text-navy-700 transition-colors">
            Projects
          </Link>
          <span className="text-navy-500/40">›</span>
          <span className="text-navy-900 font-semibold">{project.code}</span>
          {project.clientCompanyName && (
            <>
              <span className="text-navy-500/40">•</span>
              <span className="text-navy-600">{project.clientCompanyName}</span>
            </>
          )}
        </div>

        {phaseSyncSuccess && (
          <div className="flex items-center gap-1.5 px-3 py-1 text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-full animate-fade-in shadow-sm">
            <span>✓</span>
            <span>Phase updated to &quot;{currentPhase}&quot; & synced to ITSM tickets</span>
          </div>
        )}
      </div>

      {/* Project Header Card */}
      <Card padding="lg">
        <div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
          <div className="space-y-2.5">
            <div className="flex items-center gap-3 flex-wrap">
              <h1 className="text-2xl font-bold text-navy-900 font-[family-name:var(--font-league-spartan)]">
                {cleanProjectName(project.name, project.code)}
              </h1>
              {canManage ? (
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-semibold text-neutral-500">Status:</span>
                  <div className="relative inline-block">
                    <select
                      value={project.status}
                      disabled={isUpdatingStatus}
                      onChange={(e) => handleStatusChange(e.target.value)}
                      className={`text-xs font-bold px-3 py-1 rounded-full cursor-pointer focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors appearance-none pr-7 ${projectStatusColor(
                        project.status
                      )}`}
                    >
                      {PROJECT_STATUSES.map((s) => (
                        <option key={s.value} value={s.value} className="bg-white text-navy-900">
                          {s.label}
                        </option>
                      ))}
                    </select>
                    <span className="absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none text-[10px] text-current">
                      ▼
                    </span>
                  </div>
                  {isUpdatingStatus && (
                    <span className="text-xs text-blue-600 animate-spin">⟳</span>
                  )}
                </div>
              ) : (
                <ColorBadge colorClass={projectStatusColor(project.status)}>
                  {formatStatus(project.status)}
                </ColorBadge>
              )}

              {/* Quick Phase Changer Pill / Dropdown */}
              <div className="flex items-center gap-1.5 pl-2 border-l border-neutral-200">
                <span className="text-xs font-semibold text-neutral-500">Phase:</span>
                <div className="relative inline-block">
                  <select
                    value={currentPhase}
                    disabled={isUpdatingPhase}
                    onChange={(e) => handlePhaseChange(e.target.value)}
                    className={`text-xs font-bold px-3 py-1 rounded-full border cursor-pointer focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors appearance-none pr-7 ${phaseColorClass(
                      currentPhase
                    )}`}
                  >
                    {PHASES.map((ph) => (
                      <option key={ph} value={ph} className="bg-white text-navy-900">
                        {ph}
                      </option>
                    ))}
                  </select>
                  <span className="absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none text-[10px] text-current">
                    ▼
                  </span>
                </div>
                {isUpdatingPhase && (
                  <span className="text-xs text-blue-600 animate-spin">⟳</span>
                )}
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <p className="font-mono text-xs font-bold text-navy-600 bg-neutral-100 inline-block px-2 py-0.5 rounded border border-neutral-200">
                {project.code}
              </p>
              {project.category && (
                <span className={cn(
                  "inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold border",
                  project.category.toUpperCase() === "SAP" ? "bg-indigo-50 text-indigo-700 border-indigo-200" :
                  project.category.toUpperCase().includes("SOFTWARE") ? "bg-blue-50 text-blue-700 border-blue-200" :
                  project.category.toUpperCase().includes("SUPPORT") ? "bg-teal-50 text-teal-700 border-teal-200" :
                  project.category.toUpperCase().includes("INFRA") ? "bg-purple-50 text-purple-700 border-purple-200" :
                  project.category.toUpperCase().includes("ZOHO") ? "bg-emerald-50 text-emerald-700 border-emerald-200" :
                  project.category.toUpperCase().includes("LICEN") ? "bg-amber-50 text-amber-700 border-amber-200" :
                  project.category.toUpperCase() === "AUDIT" ? "bg-emerald-50 text-emerald-700 border-emerald-200" :
                  "bg-neutral-100 text-neutral-700 border-neutral-200"
                )}>
                  {project.category}
                </span>
              )}
              {project.projectType && (
                <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-blue-50 text-blue-700 border border-blue-200">
                  {project.projectType}
                </span>
              )}
              {project.classification && (
                <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold uppercase bg-neutral-100 text-neutral-600 border border-neutral-200">
                  {project.classification === "group" ? "Group" : "Non-Group"}
                </span>
              )}
              {project.zohoSalesOrderRef && (
                <span
                  className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded text-xs font-mono font-medium bg-navy-50 text-navy-800 border border-navy-200/80 shadow-2xs"
                  title="Zoho Sales Order No"
                >
                  <span className="text-[10px] uppercase font-sans font-bold text-navy-500">Zoho SO:</span>
                  <span className="font-semibold">{project.zohoSalesOrderRef}</span>
                </span>
              )}
              {project.poDetails && (
                <span
                  className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded text-xs font-mono font-medium bg-amber-50 text-amber-900 border border-amber-200/80 shadow-2xs"
                  title="PO Details"
                >
                  <span className="text-[10px] uppercase font-sans font-bold text-amber-700">PO:</span>
                  <span className="font-semibold">{project.poDetails}</span>
                </span>
              )}
            </div>

            {project.description && (
              <p className="text-sm text-navy-700 max-w-3xl leading-relaxed">{cleanProjectDesc(project.description, project.code)}</p>
            )}
          </div>

          {/* Action Buttons */}
          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={() => setIsScopeModalOpen(true)}
              className="px-3 py-1.5 text-xs font-medium bg-blue-50 text-blue-700 border border-blue-200 rounded-lg hover:bg-blue-100 transition-colors flex items-center gap-1.5"
            >
              <span>📋</span>
              <span>Scope Baseline</span>
            </button>
            <button
              onClick={() => setIsSolutionModalOpen(true)}
              className="px-3 py-1.5 text-xs font-medium bg-indigo-50 text-indigo-700 border border-indigo-200 rounded-lg hover:bg-indigo-100 transition-colors flex items-center gap-1.5"
            >
              <span>📐</span>
              <span>Solution Approach</span>
            </button>
            <Link
              href={`/pmt/${project.code || project.id}?tab=change_requests`}
              className="px-3 py-1.5 text-xs font-medium bg-emerald-50 text-emerald-800 border border-emerald-200 rounded-lg hover:bg-emerald-100 transition-colors flex items-center gap-1.5 shadow-2xs"
              title="Manage change requests, uploaded POs, and order value"
            >
              <span>📝</span>
              <span>Change Requests</span>
            </Link>
            <Link
              href="/pmt/governance"
              className="px-3 py-1.5 text-xs font-medium border border-neutral-200 rounded-lg text-navy-700 hover:bg-neutral-50 transition-colors"
            >
              Governance Center
            </Link>
            {(userRole === "admin" || permissions.canChangeProjectManager) && (
              <Link
                href={`/pmt/${project.id}/edit`}
                className="inline-flex items-center px-3 py-1.5 text-xs font-medium bg-neutral-100 text-neutral-700 border border-neutral-200 rounded-lg hover:bg-neutral-200 transition-colors"
              >
                <svg className="w-3.5 h-3.5 mr-1" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                </svg>
                Edit Project
              </Link>
            )}
            {(userRole === "admin" || permissions.canChangeProjectManager) && (
              <button
                type="button"
                onClick={async () => {
                  const nextAms = !project.isAms;
                  try {
                    const res = await fetch(withBase("/api/pmt/projects/ams"), {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ projectId: project.id, isAms: nextAms }),
                    });
                    const data = await res.json().catch(() => ({}));
                    if (res.ok) {
                      setProject((prev) => ({ ...prev, isAms: nextAms }));
                      router.refresh();
                    } else {
                      alert(data.error || "Failed to update AMS status.");
                    }
                  } catch (err) {
                    alert(err instanceof Error ? err.message : "Failed to update AMS status.");
                  }
                }}
                className={cn(
                  "inline-flex items-center px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors cursor-pointer",
                  project.isAms
                    ? "bg-indigo-50 text-indigo-700 border-indigo-200 hover:bg-indigo-100"
                    : "bg-white text-navy-700 border-navy-200 hover:bg-navy-50"
                )}
              >
                {project.isAms ? "✓ In AMS (Move to Projects)" : "Transfer to AMS"}
              </button>
            )}

            {/* Scrapping is destructive-adjacent, so it sits apart from
                the rest and is styled as such. A member never sees it. */}
            {(userRole === "admin" || permissions.canChangeProjectManager) && (
              <Button
                data-guide="project:scrap"
                variant="ghost"
                size="sm"
                onClick={() => router.push(`/pmt/${project.code || project.id}/scrap`)}
                className="text-danger hover:bg-danger-bg hover:text-danger"
              >
                <svg className="mr-1 h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 7h16M10 11v6M14 11v6" />
                  <path d="M6 7l1 13a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-13" />
                  <path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2" />
                </svg>
                {userRole === "admin" ? "Scrap project" : "Request scrapping"}
              </Button>
            )}

            <ExportMenu
              projectId={project.id}
              canExportFinancials={permissions.canExportFinancials}
            />
          </div>
        </div>

        {/* Meta row */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 mt-6 pt-5 border-t border-neutral-100">
          <MetaItem
            label={projectManagers.length > 1 ? "Project Managers" : "Project Manager"}
            value={projectManagers.length > 0 ? projectManagers.join(", ") : "Unassigned"}
            subtext={projectManagers.length > 1 ? undefined : project.projectManager?.jobLevel}
          />
          <MetaItem label="Client" value={project.clientCompanyName || "Internal"} />
          {permissions.canViewFinancials && (
            <>
              <MetaItem
                label="Total Order Value"
                value={project.budgetInr ? formatCurrency(Number(project.budgetInr), "INR") : "—"}
              />
              <MetaItem
                label="Target Cost (INR)"
                value={
                  project.targetMarginPercent !== undefined && project.targetMarginPercent !== null
                    ? formatCurrency(
                        project.targetCostInr !== undefined && project.targetCostInr !== null
                          ? Number(project.targetCostInr)
                          : Math.round(Number(project.budgetInr || 0) * (1 - Number(project.targetMarginPercent) / 100)),
                        "INR"
                      )
                    : formatCurrency(0, "INR")
                }
                subtext={
                  project.targetMarginPercent !== null && project.targetMarginPercent !== undefined
                    ? `${project.targetMarginPercent}% target margin`
                    : "Not calculated (default ₹0)"
                }
              />
              <MetaItem
                label="Remaining Balance"
                value={
                  project.balanceAmount !== undefined && project.balanceAmount !== null
                    ? formatCurrency(Number(project.balanceAmount), "INR")
                    : "—"
                }
                subtext={
                  project.balanceAmount !== undefined && project.balanceAmount !== null
                    ? Number(project.balanceAmount) < 0
                      ? "⚠️ Over-billed (Negative)"
                      : "Unbilled contract balance"
                    : undefined
                }
              />
            </>
          )}
          <MetaItem label="Start Date" value={formatDate(project.startDate)} />
          <MetaItem label="Planned End" value={formatDate(project.plannedEndDate)} />
          {project.actualEndDate && (
            <MetaItem label="Actual End" value={formatDate(project.actualEndDate)} />
          )}
          <MetaItem
            label="ITSM Sync"
            value={project.itsmContextId ? "Linked (Active)" : "Pending"}
            isBadge={true}
          />
          {project.zohoSalesOrderRef && (
            <MetaItem label="Zoho Sales Order No" value={project.zohoSalesOrderRef} />
          )}
          {project.poDetails && (
            <MetaItem label="PO Details" value={project.poDetails} />
          )}
        </div>
      </Card>

      {/* Delayed Project Reminder Banner for PMs / Admins */}
      {(() => {
        const statusLower = String(project.status ?? "").toLowerCase();
        const plannedIso = toDateInput(project.plannedEndDate);
        const isDelayed =
          !["closed", "cancelled", "scrapped"].includes(statusLower) &&
          Boolean(plannedIso && plannedIso < todayISO());
        if (!isDelayed || (userRole !== "pm" && userRole !== "admin")) return null;
        return (
          <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-950">
            <div>
              <span className="font-bold">Reminder: Planned End Date ({formatDate(project.plannedEndDate)}) has passed.</span>{" "}
              Please review and extend resource allocation periods in the Team tab (the project&apos;s Planned End Date will remain unchanged).
            </div>
            <button
              type="button"
              onClick={() => setSelectedTab("team")}
              className="px-3 py-1.5 rounded-lg bg-amber-900 text-white font-semibold hover:bg-amber-800 transition-colors cursor-pointer shrink-0"
            >
              Review Resource Allocations →
            </button>
          </div>
        );
      })()}

      {/* Close Project — Capture Actual End Date Modal */}
      <Modal
        isOpen={showCloseModal}
        onClose={() => !isUpdatingStatus && setShowCloseModal(false)}
        title="Close Project — Capture Actual End Date"
      >
        <div className="space-y-4">
          <p className="text-xs text-navy-600">
            Record the actual completion date for{" "}
            <strong className="text-navy-900">{project.code} — {project.name}</strong>. The Planned End Date ({formatDate(project.plannedEndDate)}) will remain preserved for variance tracking.
          </p>
          <Input
            label="Actual End Date"
            type="date"
            required
            min={toDateInput(project.startDate) || undefined}
            value={closeActualEndDate}
            onChange={(e) => setCloseActualEndDate(e.target.value)}
          />
          <div className="flex justify-end gap-2 pt-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={isUpdatingStatus}
              onClick={() => setShowCloseModal(false)}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={isUpdatingStatus}
              disabled={!closeActualEndDate}
              onClick={() => void submitStatusChange("closed", closeActualEndDate)}
            >
              Confirm Close Project
            </Button>
          </div>
        </div>
      </Modal>

      {/* Project End-to-End Flow Pipeline Banner */}
      <div className="bg-white rounded-xl border border-navy-500/10 p-4 shadow-sm overflow-x-auto">
        <div className="flex items-center justify-between mb-2">
          <span className="text-xs font-bold text-navy-900 uppercase tracking-wider">
            Project End-to-End Lifecycle — Acceleron Delivery Framework
          </span>
          <span className="text-xs font-semibold px-2 py-0.5 rounded bg-blue-50 text-blue-700">
            Phase: {currentPhase}
          </span>
        </div>
        <div className="flex items-center justify-between min-w-[760px] gap-2 pt-2">
          {lifecycleSteps.map((step, idx) => {
            const isCompleted = step.status === "completed";
            const isIdle = step.status === "pending" || step.status === "skipped";
            const title = (
              <span className={`text-xs font-bold truncate ${isIdle ? "text-navy-400" : "text-navy-900"}`}>
                {step.title}
              </span>
            );
            return (
              <div key={step.id} className="flex-1 relative min-w-0" title={step.detail ?? step.desc}>
                <div className="flex items-center gap-2 mb-1.5">
                  <div
                    className={`w-5 h-5 shrink-0 rounded-full flex items-center justify-center text-[10px] font-bold ${
                      isCompleted
                        ? "bg-emerald-600 text-white"
                        : isIdle
                          ? "bg-neutral-200 text-navy-500"
                          : "bg-navy-900 text-white"
                    }`}
                  >
                    {isCompleted ? "✓" : step.status === "skipped" ? "–" : idx + 1}
                  </div>
                  {step.href && userRole !== "member" && userRole !== "client" ? (
                    <Link href={step.href} className="min-w-0 truncate hover:underline">
                      {title}
                    </Link>
                  ) : (
                    title
                  )}
                </div>
                <div
                  className={`h-1.5 rounded-full ${
                    isCompleted ? "bg-emerald-500" : isIdle ? "bg-neutral-200" : "bg-navy-900"
                  }`}
                />
                <p className="text-[10px] text-navy-400 mt-1 truncate">{step.desc}</p>
              </div>
            );
          })}
        </div>
      </div>

      {/* Parent Navbar Grouping */}
      <div className="flex items-center gap-4 mb-4">
        <span className="text-xs font-bold text-navy-500 uppercase">View:</span>
        <SegmentedControl
          options={[
            { value: "all", label: "All Tabs" },
            { value: "planning", label: "1. Planning & Setup" },
            { value: "execution", label: "2. Execution" },
            { value: "quality", label: "3. Quality & Risk" },
            { value: "governance", label: "4. Governance & Docs" },
            ...(permissions.canViewFinancials ? [{ value: "financials", label: "5. Financials" }] : [])
          ]}
          value={activeGroup}
          onChange={setActiveGroup}
        />
      </div>

      {/* Tabs */}
      <Tabs
        key={activeGroup}
        tabs={tabs}
        activeTab={selectedTab}
        onTabChange={setSelectedTab}
        defaultTab={tabs[0]?.id}
        storageKey={`pmt_tab_${project.id}`}
        syncWithUrl={true}
      >
        {(activeTab) => {
          switch (activeTab) {
            case "gantt":
              return (
                <GanttEditor
                  projectId={project.id}
                  wbsItems={wbsItems}
                  milestones={milestones}
                  projectStartDate={project.startDate}
                  projectEndDate={project.plannedEndDate}
                  canReschedule={permissions.canReschedule}
                  canCreate={permissions.canCreatePlan}
                  canUpdateProgress={permissions.canUpdateProgress}
                  accessSummary={permissions.summary}
                />
              );
            case "wbs":
              return (
                <WBSEditorTab
                  projectId={project.id}
                  initialItems={wbsItems}
                  canManage={canManage}
                  onOpenComments={(item) => setActiveCommentWbsItem(item)}
                />
              );
            case "sprints":
              return (
                <SprintPlanningBoard
                  sprints={sprints}
                  wbsItems={localWbsItems}
                  onSprintCreate={async (sprintData) => {
                    const res = await fetch(`/api/pmt/projects/${project.id}/sprints`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify(sprintData),
                    });
                    if (res.ok) {
                      const data = await res.json();
                      setSprints(prev => [...prev, data.sprint]);
                    }
                  }}
                  onSprintUpdate={async (sprintId, updates) => {
                    const res = await fetch(`/api/pmt/projects/${project.id}/sprints/${sprintId}`, {
                      method: "PATCH",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify(updates),
                    });
                    if (res.ok) {
                      const data = await res.json();
                      setSprints(prev => prev.map(s => s.id === sprintId ? data.sprint : s));
                    }
                  }}
                  onWbsAssignToSprint={async (wbsId, sprintId) => {
                    const res = await fetch(`/api/pmt/projects/${project.id}/wbs/${wbsId}`, {
                      method: "PATCH",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ sprint_id: sprintId || null }),
                    });
                    if (res.ok) {
                      setLocalWbsItems(prev => prev.map(w => w.id === wbsId ? { ...w, sprintId: sprintId || undefined } : w));
                    }
                  }}
                  onWbsUpdate={async () => {}}
                  onCreateWbsItem={async (name) => {
                    const res = await fetch(`/api/pmt/projects/${project.id}/wbs`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ name }),
                    });
                    if (res.ok) {
                      const data = await res.json();
                      if (data.wbsItem) {
                        setLocalWbsItems(prev => [...prev, data.wbsItem]);
                      }
                    }
                  }}
                />
              );
            case "board":
              return (
                <TaskKanbanBoard
                  sprints={sprints}
                  wbsItems={localWbsItems}
                  onWbsUpdate={async (wbsId, updates) => {
                    const res = await fetch(`/api/pmt/projects/${project.id}/wbs/${wbsId}`, {
                      method: "PATCH",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify(updates),
                    });
                    if (res.ok) {
                      const data = await res.json();
                      if (data.wbsItem) {
                        setLocalWbsItems(prev => prev.map(w => w.id === wbsId ? data.wbsItem : w));
                      }
                    }
                  }}
                />
              );
            case "requirements":
              return (
                <RequirementsTab
                  projectId={project.id}
                  initialRequirements={requirements}
                  initialFolders={reqFolders}
                  canManage={canManage}
                />
              );
            case "traceability":
              return (
                <TraceabilityTab
                  requirements={requirements}
                  testCases={testCases}
                  wbsItems={localWbsItems}
                />
              );
            case "tests":
              return (
                <TestCasesTab
                  projectId={project.id}
                  initialTestCases={testCases}
                  initialSuites={testSuites}
                  requirements={requirements}
                  wbsItems={localWbsItems}
                  canManage={canManage}
                />
              );
            case "tickets":
              return (
                <ProjectTicketsTab
                  tickets={tickets}
                  projectCode={project.code}
                  currentPhase={currentPhase}
                />
              );
            case "milestones":
              return (
                <MilestonesEditorTab
                  projectId={project.id}
                  initialMilestones={milestones}
                  canManage={canManage}
                />
              );
            case "change_requests":
              return (
                <ChangeRequestsTab
                  projectId={project.id}
                  projectCode={project.code}
                  canManage={canManage}
                  currency={project.currency || "INR"}
                  onOrderValueUpdated={(newOv, newCrVal, newInitVal) => {
                    setProject((prev) => ({
                      ...prev,
                      budgetInr: newOv,
                      totalOrderValueInr: newOv,
                      balanceAmount: Math.round((newOv - Number(prev.invoicedAmount || 0)) * 100) / 100,
                      ...(newCrVal !== undefined ? { crValueInr: newCrVal } : {}),
                      ...(newInitVal !== undefined ? { initialOrderValueInr: newInitVal } : {}),
                    }));
                  }}
                />
              );
            case "invoices":
              if (!permissions.canViewFinancials) return null;
              return (
                <InvoicesTab
                  projectId={project.id}
                  projectCode={project.code}
                  clientName={project.clientCompanyName}
                  orderValue={Number(project.budgetInr || 0)}
                  canManage={permissions.canManageInvoices}
                  onBillingChange={({ invoicedAmount, balanceAmount }) => {
                    setProject((prev) => ({
                      ...prev,
                      invoicedAmount,
                      balanceAmount,
                    }));
                  }}
                />
              );
            case "notifications":
              return (
                <NotificationsTab
                  projectId={project.id}
                  projectCode={project.code}
                />
              );
            case "governance":
              return (
                <GovernanceTab
                  projectId={project.id}
                  reviews={reviews}
                  wbsTree={wbsItems}
                />
              );
            case "team":
              return (
                <TeamTab
                  projectId={project.id}
                  projectStartDate={project.startDate}
                  projectEndDate={project.plannedEndDate || project.actualEndDate}
                  currency={project.currency || "INR"}
                />
              );
            case "timesheets":
              return <TimesheetsTab projectId={project.id} userRole={userRole} />;
            case "financials":
              return permissions.canViewFinancials ? (
                <FinancialsTab
                  projectId={project.id}
                  canManageBilling={permissions.canManageInvoices}
                  currency="INR"
                />
              ) : null;
            case "risks":
              return <RisksTab risks={risks} />;
            case "documents":
              return <DocumentsTab projectId={project.id} userRole={userRole as any} />;
            case "client_access":
              return <ClientAccessTab projectId={project.id} canManage={userRole === "admin" || userRole === "pm"} />;
            default:
              return null;
          }
        }}
      </Tabs>



      {/* WBS Client Comments Modal */}
      <WBSCommentsModal
        isOpen={!!activeCommentWbsItem}
        onClose={() => setActiveCommentWbsItem(null)}
        wbsItem={activeCommentWbsItem}
        projectId={project.id}
      />

      {/* Scope & Solution Approach Modals */}
      <ScopeAndSolutionModals
        isScopeOpen={isScopeModalOpen}
        onCloseScope={() => setIsScopeModalOpen(false)}
        isSolutionOpen={isSolutionModalOpen}
        onCloseSolution={() => setIsSolutionModalOpen(false)}
        projectId={project.id}
        projectCode={project.code}
        projectName={project.name}
        clientName={project.clientCompanyName}
        scopeBaseline={project.scopeBaseline}
        solutionApproach={project.solutionApproach}
      />


      {scrapNotice && (
        <div
          role="status"
          className="fixed bottom-6 left-1/2 z-[70] -translate-x-1/2 rounded-xl border border-navy-900/10 bg-surface px-4 py-3 text-[13px] text-navy-800 shadow-lg animate-[modal-in_240ms_var(--ease-out-soft)_both]"
        >
          {scrapNotice}
          <button
            onClick={() => setScrapNotice("")}
            className="ml-3 cursor-pointer font-semibold text-navy-400 hover:text-navy-900"
          >
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}

function MetaItem({
  label,
  value,
  subtext,
  isBadge,
  valueClassName,
}: {
  label: string;
  value: React.ReactNode;
  subtext?: React.ReactNode;
  isBadge?: boolean;
  valueClassName?: string;
}) {
  return (
    <div>
      <p className="text-[11px] font-semibold text-neutral-400 uppercase tracking-wider">{label}</p>
      {isBadge ? (
        <span className="inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 mt-1">
          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
          {value}
        </span>
      ) : (
        <p className={cn("text-sm font-semibold text-navy-900 mt-0.5 truncate", valueClassName)}>
          {value}
        </p>
      )}
      {subtext && <div className="text-[10px] text-navy-500 mt-0.5 leading-snug">{subtext}</div>}
    </div>
  );
}

// ─── Linked ITSM Tickets Tab ───────────────────────────────────────

function ProjectTicketsTab({
  tickets,
  projectCode,
  currentPhase,
}: {
  tickets: Ticket[];
  projectCode: string;
  currentPhase: string;
}) {
  const router = useRouter();

  const columns: Column<Ticket>[] = [
    {
      key: "ticketNumber",
      header: "Ticket #",
      render: (t) => (
        <span className="font-mono text-xs font-bold text-blue-600 hover:underline">
          {t.ticketNumber}
        </span>
      ),
      className: "w-32",
    },
    {
      key: "ticketType",
      header: "Type",
      render: (t) => (
        <span className={cn("text-xs font-semibold px-2 py-0.5 rounded-md inline-flex items-center gap-1.5 border", ticketTypeColor(t.ticketType))}>
          <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", ticketTypeDotColor(t.ticketType))} />
          <span>{formatStatus(t.ticketType || "incident")}</span>
        </span>
      ),
      className: "w-36",
    },
    {
      key: "subject",
      header: "Subject & Description",
      render: (t) => (
        <div className="max-w-md">
          <p className="font-medium text-navy-900 text-sm">{t.subject}</p>
          {t.description && (
            <p className="text-xs text-navy-500 line-clamp-1 mt-0.5">{t.description}</p>
          )}
        </div>
      ),
    },
    {
      key: "projectPhase",
      header: "Project Phase",
      render: (t) => (
        <span
          className={`inline-flex items-center px-2 py-0.5 text-xs font-semibold rounded-full border ${phaseColorClass(
            t.projectPhase || currentPhase
          )}`}
        >
          {t.projectPhase || currentPhase}
        </span>
      ),
      className: "w-28",
    },
    {
      key: "status",
      header: "Status",
      render: (t) => (
        <ColorBadge colorClass={ticketStatusColor(t.status)}>
          {formatStatus(t.status)}
        </ColorBadge>
      ),
      className: "w-28",
    },
    {
      key: "priority",
      header: "Priority",
      render: (t) => (
        <ColorBadge colorClass={priorityColor(t.priority || "medium")}>
          {formatStatus(t.priority || "medium")}
        </ColorBadge>
      ),
      className: "w-24",
    },
    {
      key: "agent",
      header: "Assigned Agent",
      render: (t) => (
        <div className="text-xs">
          <span className="font-medium text-navy-900">{t.agent?.fullName || "Unassigned"}</span>
          {t.agent?.jobLevel && <span className="text-[10px] text-navy-400 block">{t.agent.jobLevel}</span>}
        </div>
      ),
      className: "w-36",
    },
    {
      key: "createdAt",
      header: "Created",
      render: (t) => (
        <span className="text-xs text-navy-500 tabular-nums">{formatDate(t.createdAt)}</span>
      ),
      className: "w-28",
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-base font-bold text-navy-900">
            ITSM Tickets Linked to {projectCode}
          </h3>
          <p className="text-xs text-navy-500">
            All support tickets, incidents, and requests linked to this project under phase &quot;{currentPhase}&quot;
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link
            href={`/itsm?projectCode=${projectCode}`}
            className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-neutral-200 hover:bg-neutral-50 text-navy-700 transition-colors flex items-center gap-1"
          >
            <span>View in ITSM</span>
            <span>→</span>
          </Link>
          <Link
            href="/itsm"
            className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-navy-900 text-white hover:bg-navy-800 transition-colors flex items-center gap-1"
          >
            <span>+ New Ticket</span>
          </Link>
        </div>
      </div>

      <DataTable
        columns={columns}
        data={tickets}
        onRowClick={(t) => router.push(`/itsm/${t.ticketNumber || t.id}`)}
        emptyMessage={`No tickets currently linked to project ${projectCode}. Create a ticket from the ITSM portal.`}
      />
    </div>
  );
}

// ─── WBS Tab ───────────────────────────────────────────────────────

// ─── Milestones Tab ────────────────────────────────────────────────

// ─── Risks Tab ─────────────────────────────────────────────────────

function RisksTab({ risks }: { risks: Risk[] }) {
  const columns: Column<Risk>[] = [
    { key: "title", header: "Title", render: (r) => <span className="font-medium">{r.title}</span> },
    {
      key: "probability", header: "Probability",
      render: (r) => r.probability ? <ColorBadge colorClass={impactColor(r.probability)}>{formatStatus(r.probability)}</ColorBadge> : <span className="text-navy-500">—</span>,
    },
    {
      key: "impact", header: "Impact",
      render: (r) => r.impact ? <ColorBadge colorClass={impactColor(r.impact)}>{formatStatus(r.impact)}</ColorBadge> : <span className="text-navy-500">—</span>,
    },
    {
      key: "status", header: "Status",
      render: (r) => <ColorBadge colorClass={riskStatusColor(r.status)}>{formatStatus(r.status)}</ColorBadge>,
    },
    { key: "owner", header: "Owner", render: (r) => <span className="text-navy-700">{r.owner?.fullName || "—"}</span> },
  ];

  return <DataTable columns={columns} data={risks} emptyMessage="No risks or issues logged" />;
}
