"use client";

import React, { useState, useEffect, useCallback } from "react";
import { formatCurrency, formatDate } from "@/lib/utils";
import { StatCard } from "@/components/ui/Card";
import { ColorBadge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { todayISO, todayPlusISO, toDateInput } from "@/lib/dates";

interface Invoice {
  id: string;
  project_id: string;
  invoice_number: string;
  client_name: string;
  amount_inr: string;
  tax_amount_inr: string;
  total_amount_inr: string;
  currency: string;
  status: "draft" | "sent" | "paid" | "overdue";
  issue_date: string;
  due_date: string;
  paid_at: string | null;
  notes: string | null;
  created_at: string;
}

interface BillingSummary {
  orderValue: number;
  pmtInvoicesNet: number;
  zohoInvoicedAmount: number;
  invoicedAmount: number;
  balanceAmount: number;
}

interface Props {
  projectId: string;
  projectCode: string;
  clientName?: string;
  orderValue?: number;
  canManage?: boolean;
  onBillingChange?: (summary: { invoicedAmount: number; balanceAmount: number }) => void;
}

function defaultInvoiceNumber() {
  const year = new Date().getFullYear();
  return `INV-${year}-${String(Math.floor(Math.random() * 900) + 100)}`;
}

export function InvoicesTab({
  projectId,
  projectCode,
  clientName,
  orderValue = 0,
  canManage = true,
  onBillingChange,
}: Props) {
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [summary, setSummary] = useState<BillingSummary | null>(null);
  const [loading, setLoading] = useState(true);

  // Create / Edit Modal State
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingInvoice, setEditingInvoice] = useState<Invoice | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // Delete Confirmation Modal State
  const [deletingInvoice, setDeletingInvoice] = useState<Invoice | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // Form State
  const [invoiceNumber, setInvoiceNumber] = useState(defaultInvoiceNumber);
  const [formClientName, setFormClientName] = useState(clientName || "");
  const [amountInr, setAmountInr] = useState("");
  const [gstPercent, setGstPercent] = useState("18");
  const [status, setStatus] = useState<"draft" | "sent" | "paid" | "overdue">("sent");
  const [issueDate, setIssueDate] = useState(todayISO());
  const [dueDate, setDueDate] = useState(todayPlusISO(30));
  const [notes, setNotes] = useState("");

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  const applySummary = useCallback(
    (nextSummary?: BillingSummary | null) => {
      if (!nextSummary) return;
      setSummary(nextSummary);
      onBillingChange?.({
        invoicedAmount: nextSummary.invoicedAmount,
        balanceAmount: nextSummary.balanceAmount,
      });
    },
    [onBillingChange]
  );

  const fetchInvoices = useCallback(async () => {
    try {
      const res = await fetch(`/api/pmt/projects/${projectCode || projectId}/invoices`, {
        cache: "no-store",
      });
      if (res.ok) {
        const json = await res.json();
        setInvoices(json.data || []);
        if (json.summary) {
          applySummary(json.summary);
        }
      }
    } catch (err) {
      console.error("Failed to load invoices", err);
    } finally {
      setLoading(false);
    }
  }, [projectId, projectCode, applySummary]);

  useEffect(() => {
    fetchInvoices();
  }, [fetchInvoices]);

  const openCreateModal = () => {
    setEditingInvoice(null);
    setFormError(null);
    setInvoiceNumber(defaultInvoiceNumber());
    setFormClientName(clientName || "");
    setAmountInr("");
    setGstPercent("18");
    setStatus("sent");
    setIssueDate(todayISO());
    setDueDate(todayPlusISO(30));
    setNotes("");
    setIsModalOpen(true);
  };

  const openEditModal = (inv: Invoice) => {
    const base = parseFloat(inv.amount_inr) || 0;
    const tax = parseFloat(inv.tax_amount_inr) || 0;
    const derivedRate = base > 0 ? Math.round((tax / base) * 10000) / 100 : 18;

    setEditingInvoice(inv);
    setFormError(null);
    setInvoiceNumber(inv.invoice_number);
    setFormClientName(inv.client_name);
    setAmountInr(String(base));
    setGstPercent(String(derivedRate));
    setStatus(inv.status);
    setIssueDate(toDateInput(inv.issue_date) || todayISO());
    setDueDate(toDateInput(inv.due_date) || todayPlusISO(30));
    setNotes(inv.notes || "");
    setIsModalOpen(true);
  };

  const handleSaveInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const base = parseFloat(amountInr);
    if (!invoiceNumber.trim() || !formClientName.trim() || !Number.isFinite(base) || base <= 0) {
      setFormError("Please enter an invoice number, client name, and a positive taxable amount.");
      return;
    }

    const rate = parseFloat(gstPercent);
    const effectiveRate = Number.isFinite(rate) && rate >= 0 ? rate : 0;
    const tax = Math.round(base * (effectiveRate / 100) * 100) / 100;
    const total = Math.round((base + tax) * 100) / 100;

    setIsSubmitting(true);
    try {
      const isEdit = Boolean(editingInvoice);
      const res = await fetch(`/api/pmt/projects/${projectCode || projectId}/invoices`, {
        method: isEdit ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(isEdit ? { invoiceId: editingInvoice!.id } : {}),
          invoice_number: invoiceNumber.trim(),
          client_name: formClientName.trim(),
          amount_inr: base,
          tax_amount_inr: tax,
          total_amount_inr: total,
          issue_date: issueDate,
          due_date: dueDate,
          status,
          notes: notes.trim(),
        }),
      });

      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        showToast(
          isEdit
            ? `Invoice ${invoiceNumber.trim()} updated!`
            : `Invoice ${invoiceNumber.trim()} created!`
        );
        setIsModalOpen(false);
        setEditingInvoice(null);
        if (json.summary) applySummary(json.summary);
        await fetchInvoices();
      } else {
        setFormError(json.error || `Failed to ${isEdit ? "update" : "create"} invoice.`);
      }
    } catch (err: any) {
      setFormError(err?.message || "Unexpected error saving invoice.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleMarkAsPaid = async (inv: Invoice) => {
    try {
      const res = await fetch(`/api/pmt/projects/${projectCode || projectId}/invoices`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          invoiceId: inv.id,
          status: "paid",
        }),
      });

      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        showToast(`Invoice ${inv.invoice_number} marked as Paid!`);
        if (json.summary) applySummary(json.summary);
        await fetchInvoices();
      } else {
        alert(json.error || "Failed to update invoice.");
      }
    } catch (err: any) {
      alert("Error updating invoice: " + err.message);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingInvoice) return;
    setIsDeleting(true);
    try {
      const res = await fetch(
        `/api/pmt/projects/${projectCode || projectId}/invoices?invoiceId=${encodeURIComponent(deletingInvoice.id)}`,
        { method: "DELETE" }
      );
      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        showToast(`Invoice ${deletingInvoice.invoice_number} deleted.`);
        setDeletingInvoice(null);
        if (json.summary) applySummary(json.summary);
        await fetchInvoices();
      } else {
        alert(json.error || "Failed to delete invoice.");
      }
    } catch (err: any) {
      alert("Error deleting invoice: " + err.message);
    } finally {
      setIsDeleting(false);
    }
  };

  // Financial KPIs
  const pmtTaxableTotal = invoices.reduce((acc, i) => acc + (parseFloat(i.amount_inr) || 0), 0);
  const totalBilledIncGst = invoices.reduce((acc, i) => acc + (parseFloat(i.total_amount_inr) || 0), 0);
  const totalPaidIncGst = invoices
    .filter((i) => i.status === "paid")
    .reduce((acc, i) => acc + (parseFloat(i.total_amount_inr) || 0), 0);
  const totalPendingIncGst = totalBilledIncGst - totalPaidIncGst;

  const effectiveOrderValue = summary ? summary.orderValue : Number(orderValue || 0);
  const effectiveInvoicedExclGst = summary ? summary.invoicedAmount : pmtTaxableTotal;
  const effectiveRemainingBalance = summary
    ? summary.balanceAmount
    : Math.round((effectiveOrderValue - effectiveInvoicedExclGst) * 100) / 100;

  // Live preview inside modal
  const formBaseNum = parseFloat(amountInr) || 0;
  const formRateNum = Number.isFinite(parseFloat(gstPercent)) && parseFloat(gstPercent) >= 0 ? parseFloat(gstPercent) : 0;
  const formTaxNum = Math.round(formBaseNum * (formRateNum / 100) * 100) / 100;
  const formTotalNum = Math.round((formBaseNum + formTaxNum) * 100) / 100;
  const editingPrevBase = editingInvoice ? parseFloat(editingInvoice.amount_inr) || 0 : 0;
  const projectedRemaining =
    Math.round((effectiveRemainingBalance + editingPrevBase - formBaseNum) * 100) / 100;

  const getStatusBadge = (st: string) => {
    switch (st) {
      case "paid":
        return <ColorBadge colorClass="bg-emerald-50 text-emerald-700 border border-emerald-200">PAID</ColorBadge>;
      case "sent":
        return <ColorBadge colorClass="bg-blue-50 text-blue-700 border border-blue-200">DISPATCHED</ColorBadge>;
      case "overdue":
        return <ColorBadge colorClass="bg-rose-50 text-rose-700 border border-rose-200">OVERDUE</ColorBadge>;
      default:
        return <ColorBadge colorClass="bg-neutral-100 text-navy-700">DRAFT</ColorBadge>;
    }
  };

  if (loading) return <div className="p-6 h-64 bg-navy-50 animate-pulse rounded-xl" />;

  return (
    <div className="space-y-6">
      {/* Toast Alert */}
      {toastMessage && (
        <div className="fixed bottom-6 right-6 z-50 flex items-center gap-3 bg-navy-900 text-white px-5 py-3 rounded-xl shadow-2xl border border-navy-700">
          <svg className="w-5 h-5 text-emerald-400" viewBox="0 0 20 20" fill="currentColor">
            <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
          </svg>
          <span className="text-sm font-medium">{toastMessage}</span>
        </div>
      )}

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard
          label="Order Value (Excl. GST)"
          value={formatCurrency(effectiveOrderValue)}
          hint="Contract value before tax"
          icon={
            <svg className="w-5 h-5 text-navy-600" viewBox="0 0 20 20" fill="currentColor">
              <path d="M4 4a2 2 0 00-2 2v1h16V6a2 2 0 00-2-2H4z" />
              <path fillRule="evenodd" d="M18 9H2v5a2 2 0 002 2h12a2 2 0 002-2V9zM4 13a1 1 0 011-1h1a1 1 0 110 2H5a1 1 0 01-1-1zm5-1a1 1 0 100 2h1a1 1 0 100-2H9z" clipRule="evenodd" />
            </svg>
          }
        />
        <StatCard
          label="Invoiced (Excl. GST)"
          value={formatCurrency(effectiveInvoicedExclGst)}
          hint={
            summary && summary.zohoInvoicedAmount > 0
              ? `Inc. GST (PMT): ${formatCurrency(totalBilledIncGst)} · Prior SO: ${formatCurrency(summary.zohoInvoicedAmount)}`
              : `Total Inc. GST: ${formatCurrency(totalBilledIncGst)}`
          }
          icon={
            <svg className="w-5 h-5 text-blue-600" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M4 4a2 2 0 00-2 2v4a2 2 0 002 2V6h10a2 2 0 00-2-2H4zm2 6a2 2 0 012-2h8a2 2 0 012 2v4a2 2 0 01-2 2H8a2 2 0 01-2-2v-4zm6 4a2 2 0 100-4 2 2 0 000 4z" clipRule="evenodd" />
            </svg>
          }
        />
        <StatCard
          label="Remaining Balance"
          value={formatCurrency(effectiveRemainingBalance)}
          tone={effectiveRemainingBalance < 0 ? "critical" : "default"}
          hint={
            effectiveRemainingBalance < 0
              ? "Over-billed (Order Value − Excl. GST)"
              : "Order Value − Invoiced (Excl. GST)"
          }
          icon={
            <svg
              className={`w-5 h-5 ${effectiveRemainingBalance < 0 ? "text-rose-600" : "text-amber-500"}`}
              viewBox="0 0 20 20"
              fill="currentColor"
            >
              <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm1-12a1 1 0 10-2 0v4a1 1 0 00.293.707l2.828 2.829a1 1 0 101.415-1.415L11 9.586V6z" clipRule="evenodd" />
            </svg>
          }
        />
        <StatCard
          label="Collected / Paid"
          value={formatCurrency(totalPaidIncGst)}
          hint={`Pending (Inc. GST): ${formatCurrency(totalPendingIncGst)}`}
          icon={
            <svg className="w-5 h-5 text-emerald-600" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
            </svg>
          }
        />
      </div>

      {/* Invoices List Header & Action */}
      <div className="bg-white rounded-xl border border-navy-500/10 shadow-sm overflow-hidden">
        <div className="bg-navy-50/50 px-5 py-4 border-b border-navy-500/10 flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h3 className="font-bold text-navy-900">Project Billing &amp; Milestone Invoices</h3>
            <p className="text-xs text-navy-500">
              Taxable amounts (without GST/tax) are deducted from Order Value to compute Remaining Balance.
            </p>
          </div>
          {canManage && (
            <Button size="sm" onClick={openCreateModal}>
              <svg className="w-4 h-4 mr-1.5" viewBox="0 0 20 20" fill="currentColor">
                <path fillRule="evenodd" d="M10 3a1 1 0 011 1v5h5a1 1 0 110 2h-5v5a1 1 0 11-2 0v-5H4a1 1 0 110-2h5V4a1 1 0 011-1z" clipRule="evenodd" />
              </svg>
              Create Invoice
            </Button>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm text-navy-900">
            <thead className="bg-neutral-50/75 text-xs uppercase font-semibold text-navy-500 border-b border-neutral-100">
              <tr>
                <th className="px-5 py-3">Invoice #</th>
                <th className="px-5 py-3">Client</th>
                <th className="px-5 py-3">Issue Date</th>
                <th className="px-5 py-3">Due Date</th>
                <th className="px-5 py-3 text-right">Taxable (Excl. GST)</th>
                <th className="px-5 py-3 text-right">GST</th>
                <th className="px-5 py-3 text-right">Total (Inc. GST)</th>
                <th className="px-5 py-3">Status</th>
                {canManage && <th className="px-5 py-3 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {invoices.length === 0 ? (
                <tr>
                  <td colSpan={canManage ? 9 : 8} className="px-5 py-10 text-center text-navy-400">
                    No invoices recorded for this project yet.
                  </td>
                </tr>
              ) : (
                invoices.map((inv) => (
                  <tr key={inv.id} className="hover:bg-neutral-50/60 transition-colors">
                    <td className="px-5 py-4 font-mono font-bold text-navy-900 whitespace-nowrap">
                      {inv.invoice_number}
                    </td>
                    <td className="px-5 py-4 font-medium text-navy-800">
                      {inv.client_name}
                      {inv.notes && (
                        <p className="text-xs text-navy-400 truncate max-w-xs">{inv.notes}</p>
                      )}
                    </td>
                    <td className="px-5 py-4 tabular-nums text-navy-600 text-xs whitespace-nowrap">
                      {formatDate(inv.issue_date)}
                    </td>
                    <td className="px-5 py-4 tabular-nums text-navy-600 text-xs whitespace-nowrap">
                      {formatDate(inv.due_date)}
                    </td>
                    <td className="px-5 py-4 text-right tabular-nums text-navy-800 font-semibold whitespace-nowrap">
                      {formatCurrency(parseFloat(inv.amount_inr))}
                    </td>
                    <td className="px-5 py-4 text-right tabular-nums text-navy-500 text-xs whitespace-nowrap">
                      {formatCurrency(parseFloat(inv.tax_amount_inr || "0"))}
                    </td>
                    <td className="px-5 py-4 text-right tabular-nums text-navy-900 font-bold whitespace-nowrap">
                      {formatCurrency(parseFloat(inv.total_amount_inr))}
                    </td>
                    <td className="px-5 py-4 whitespace-nowrap">
                      {getStatusBadge(inv.status)}
                      {inv.status === "paid" && inv.paid_at && (
                        <p className="text-[10px] text-navy-400 mt-0.5">{formatDate(inv.paid_at)}</p>
                      )}
                    </td>
                    {canManage && (
                      <td className="px-5 py-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          {inv.status !== "paid" && (
                            <button
                              type="button"
                              onClick={() => handleMarkAsPaid(inv)}
                              className="px-2.5 py-1 text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg hover:bg-emerald-100 transition-colors cursor-pointer"
                            >
                              Mark Paid
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => openEditModal(inv)}
                            className="px-2.5 py-1 text-xs font-semibold text-navy-700 bg-neutral-50 border border-neutral-200 rounded-lg hover:bg-neutral-100 transition-colors cursor-pointer"
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeletingInvoice(inv)}
                            className="px-2.5 py-1 text-xs font-semibold text-rose-700 bg-rose-50 border border-rose-200 rounded-lg hover:bg-rose-100 transition-colors cursor-pointer"
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Create / Edit Invoice Modal */}
      <Modal
        isOpen={isModalOpen}
        onClose={() => {
          setIsModalOpen(false);
          setEditingInvoice(null);
          setFormError(null);
        }}
        title={editingInvoice ? `Edit Invoice ${editingInvoice.invoice_number}` : "Generate Milestone Tax Invoice"}
        footer={
          <div className="flex justify-end gap-2 w-full">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setIsModalOpen(false);
                setEditingInvoice(null);
                setFormError(null);
              }}
            >
              Cancel
            </Button>
            <Button size="sm" onClick={handleSaveInvoice} disabled={isSubmitting}>
              {isSubmitting
                ? editingInvoice
                  ? "Saving..."
                  : "Generating..."
                : editingInvoice
                  ? "Save Changes"
                  : "Generate & Dispatch"}
            </Button>
          </div>
        }
      >
        <form onSubmit={handleSaveInvoice} className="space-y-4">
          {formError && (
            <div className="rounded-lg bg-rose-50 border border-rose-200 px-3 py-2 text-xs text-rose-700 font-medium">
              {formError}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-navy-700 uppercase tracking-wider mb-1">
                Invoice # *
              </label>
              <input
                type="text"
                value={invoiceNumber}
                onChange={(e) => setInvoiceNumber(e.target.value)}
                required
                className="w-full text-sm font-mono border border-neutral-200 rounded-lg px-3 py-2 text-navy-900 focus:outline-none focus:ring-2 focus:ring-navy-700/20"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-navy-700 uppercase tracking-wider mb-1">
                Client Organization *
              </label>
              <input
                type="text"
                value={formClientName}
                onChange={(e) => setFormClientName(e.target.value)}
                required
                className="w-full text-sm border border-neutral-200 rounded-lg px-3 py-2 text-navy-900 focus:outline-none focus:ring-2 focus:ring-navy-700/20"
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="block text-xs font-semibold text-navy-700 uppercase tracking-wider mb-1">
                Taxable Amount (Excl. GST, INR) *
              </label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={amountInr}
                onChange={(e) => setAmountInr(e.target.value)}
                placeholder="e.g. 250000"
                required
                className="w-full text-sm border border-neutral-200 rounded-lg px-3 py-2 text-navy-900 focus:outline-none focus:ring-2 focus:ring-navy-700/20"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-navy-700 uppercase tracking-wider mb-1">
                GST (%)
              </label>
              <input
                type="number"
                step="0.01"
                min="0"
                max="100"
                value={gstPercent}
                onChange={(e) => setGstPercent(e.target.value)}
                className="w-full text-sm border border-neutral-200 rounded-lg px-3 py-2 text-navy-900 focus:outline-none focus:ring-2 focus:ring-navy-700/20"
              />
            </div>
          </div>

          <div className="space-y-1.5 text-xs bg-neutral-50 border border-neutral-200/80 p-3 rounded-lg">
            <div className="flex items-center justify-between text-navy-600">
              <span>GST ({formRateNum}%):</span>
              <span className="tabular-nums font-medium">{formatCurrency(formTaxNum)}</span>
            </div>
            <div className="flex items-center justify-between text-navy-900 font-bold">
              <span>Total Invoice (Inc. GST):</span>
              <span className="tabular-nums">{formatCurrency(formTotalNum)}</span>
            </div>
            <div className="border-t border-neutral-200 pt-1.5 mt-1.5 flex items-center justify-between text-navy-600">
              <span>Deducted from Order Value (Excl. GST):</span>
              <span className="tabular-nums font-semibold text-navy-900">{formatCurrency(formBaseNum)}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-navy-600">Projected Remaining Balance:</span>
              <span
                className={`tabular-nums font-bold ${
                  projectedRemaining < 0 ? "text-rose-600" : "text-emerald-700"
                }`}
              >
                {formatCurrency(projectedRemaining)}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-semibold text-navy-700 uppercase tracking-wider mb-1">
                Status
              </label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as "draft" | "sent" | "paid" | "overdue")}
                className="w-full text-sm border border-neutral-200 rounded-lg px-3 py-2 text-navy-900 bg-white focus:outline-none focus:ring-2 focus:ring-navy-700/20"
              >
                <option value="draft">Draft</option>
                <option value="sent">Dispatched</option>
                <option value="paid">Paid</option>
                <option value="overdue">Overdue</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-navy-700 uppercase tracking-wider mb-1">
                Issue Date *
              </label>
              <input
                type="date"
                value={issueDate}
                onChange={(e) => setIssueDate(e.target.value)}
                required
                className="w-full text-sm border border-neutral-200 rounded-lg px-3 py-2 text-navy-900 focus:outline-none focus:ring-2 focus:ring-navy-700/20"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-navy-700 uppercase tracking-wider mb-1">
                Due Date *
              </label>
              <input
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                required
                className="w-full text-sm border border-neutral-200 rounded-lg px-3 py-2 text-navy-900 focus:outline-none focus:ring-2 focus:ring-navy-700/20"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-navy-700 uppercase tracking-wider mb-1">
              Milestone / Scope Notes
            </label>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Milestone 2 Sign-off, Core module deployment payment..."
              className="w-full text-sm border border-neutral-200 rounded-lg px-3 py-2 text-navy-900 focus:outline-none focus:ring-2 focus:ring-navy-700/20"
            />
          </div>
        </form>
      </Modal>

      {/* Delete Confirmation Modal */}
      <Modal
        isOpen={Boolean(deletingInvoice)}
        onClose={() => !isDeleting && setDeletingInvoice(null)}
        title="Delete Invoice"
        footer={
          <div className="flex justify-end gap-2 w-full">
            <Button
              variant="secondary"
              size="sm"
              disabled={isDeleting}
              onClick={() => setDeletingInvoice(null)}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={isDeleting}
              onClick={handleConfirmDelete}
              className="bg-rose-600 hover:bg-rose-700 text-white"
            >
              {isDeleting ? "Deleting..." : "Delete Invoice"}
            </Button>
          </div>
        }
      >
        {deletingInvoice && (
          <div className="space-y-3 text-sm text-navy-700">
            <p>
              Are you sure you want to permanently delete invoice{" "}
              <strong className="font-mono text-navy-900">{deletingInvoice.invoice_number}</strong>?
            </p>
            <div className="rounded-lg bg-neutral-50 border border-neutral-200 p-3 text-xs space-y-1">
              <div className="flex justify-between">
                <span className="text-navy-500">Taxable Amount (Excl. GST):</span>
                <span className="font-semibold text-navy-900">
                  {formatCurrency(parseFloat(deletingInvoice.amount_inr))}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-navy-500">Total (Inc. GST):</span>
                <span className="font-semibold text-navy-900">
                  {formatCurrency(parseFloat(deletingInvoice.total_amount_inr))}
                </span>
              </div>
            </div>
            <p className="text-xs text-navy-500">
              Deleting this invoice will automatically add{" "}
              <strong>{formatCurrency(parseFloat(deletingInvoice.amount_inr))}</strong> back to the
              project&apos;s Remaining Balance.
            </p>
          </div>
        )}
      </Modal>
    </div>
  );
}
