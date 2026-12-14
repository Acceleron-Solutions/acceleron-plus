import { NextRequest, NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { projectDb } from "@/lib/db";
import { serverError } from "@/lib/route-helpers";
import { randomUUID } from "crypto";
import { requireProjectCapability } from "@/lib/auth";
import { recalculateProjectBillingBalance } from "@/lib/project-billing";

function parseNonNegNumber(val: unknown): number | null {
  if (val === undefined || val === null || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const guard = await requireProjectCapability(id, "invoice.view");
    if (!guard.ok) return guard.response;
    const projectId = guard.project.id;

    const [invoices, summary] = await Promise.all([
      projectDb("invoices")
        .where("project_id", projectId)
        .orderBy("issue_date", "desc"),
      recalculateProjectBillingBalance(projectId, false),
    ]);

    return NextResponse.json({ success: true, data: invoices, summary });
  } catch (error) {
    return serverError("invoices", error);
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const guard = await requireProjectCapability(id, "invoice.manage");
    if (!guard.ok) return guard.response;
    const projectId = guard.project.id;

    const body = await req.json();

    const {
      invoice_number,
      client_name,
      amount_inr,
      tax_amount_inr,
      total_amount_inr,
      issue_date,
      due_date,
      status = "sent",
      notes,
    } = body;

    const baseAmount = parseNonNegNumber(amount_inr);
    if (!invoice_number || !client_name || baseAmount === null || baseAmount <= 0) {
      return NextResponse.json(
        { success: false, error: "Missing required fields (invoice_number, client_name, positive amount_inr)" },
        { status: 400 }
      );
    }

    const parsedTax = parseNonNegNumber(tax_amount_inr);
    const taxAmount = parsedTax !== null ? parsedTax : baseAmount * 0.18;
    const parsedTotal = parseNonNegNumber(total_amount_inr);
    const totalAmount = parsedTotal !== null ? parsedTotal : baseAmount + taxAmount;

    const nowIso = new Date().toISOString();
    const newInvoice = {
      id: randomUUID(),
      project_id: projectId,
      invoice_number: String(invoice_number).trim(),
      client_name: String(client_name).trim(),
      amount_inr: baseAmount.toFixed(2),
      tax_amount_inr: taxAmount.toFixed(2),
      total_amount_inr: totalAmount.toFixed(2),
      currency: "INR",
      status,
      issue_date: issue_date ? new Date(issue_date).toISOString() : nowIso,
      due_date: due_date ? new Date(due_date).toISOString() : new Date(Date.now() + 30 * 86400000).toISOString(),
      paid_at: status === "paid" ? nowIso : null,
      notes: notes ? String(notes).trim() : null,
      created_at: nowIso,
      updated_at: nowIso,
    };

    await projectDb("invoices").insert(newInvoice);

    const summary = await recalculateProjectBillingBalance(projectId, true);
    revalidatePath("/pmt");
    revalidatePath(`/pmt/${guard.project.code}`);

    return NextResponse.json({ success: true, data: newInvoice, summary });
  } catch (error) {
    return serverError("invoices", error);
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const guard = await requireProjectCapability(id, "invoice.manage");
    if (!guard.ok) return guard.response;
    const projectId = guard.project.id;

    const body = await req.json();
    const {
      invoiceId,
      invoice_number,
      client_name,
      amount_inr,
      tax_amount_inr,
      total_amount_inr,
      issue_date,
      due_date,
      status,
      paid_at,
      notes,
    } = body;

    if (!invoiceId) {
      return NextResponse.json({ success: false, error: "Missing invoiceId" }, { status: 400 });
    }

    const existing = await projectDb("invoices")
      .where({ id: invoiceId, project_id: projectId })
      .first();

    if (!existing) {
      return NextResponse.json(
        { success: false, error: "That invoice does not belong to this project." },
        { status: 404 }
      );
    }

    const updates: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };

    if (invoice_number !== undefined) {
      const trimmed = String(invoice_number).trim();
      if (!trimmed) {
        return NextResponse.json({ success: false, error: "Invoice number cannot be empty." }, { status: 400 });
      }
      updates.invoice_number = trimmed;
    }

    if (client_name !== undefined) {
      const trimmed = String(client_name).trim();
      if (!trimmed) {
        return NextResponse.json({ success: false, error: "Client name cannot be empty." }, { status: 400 });
      }
      updates.client_name = trimmed;
    }

    const parsedBase = parseNonNegNumber(amount_inr);
    const parsedTax = parseNonNegNumber(tax_amount_inr);
    const parsedTotal = parseNonNegNumber(total_amount_inr);

    if (amount_inr !== undefined) {
      if (parsedBase === null || parsedBase <= 0) {
        return NextResponse.json({ success: false, error: "Taxable amount must be greater than zero." }, { status: 400 });
      }
      updates.amount_inr = parsedBase.toFixed(2);
      const nextTax = parsedTax !== null ? parsedTax : Number(existing.tax_amount_inr ?? 0);
      updates.tax_amount_inr = nextTax.toFixed(2);
      updates.total_amount_inr = (parsedTotal !== null ? parsedTotal : parsedBase + nextTax).toFixed(2);
    } else if (tax_amount_inr !== undefined && parsedTax !== null) {
      const base = Number(existing.amount_inr ?? 0);
      updates.tax_amount_inr = parsedTax.toFixed(2);
      updates.total_amount_inr = (parsedTotal !== null ? parsedTotal : base + parsedTax).toFixed(2);
    } else if (total_amount_inr !== undefined && parsedTotal !== null) {
      updates.total_amount_inr = parsedTotal.toFixed(2);
    }

    if (issue_date !== undefined && issue_date) {
      updates.issue_date = new Date(issue_date).toISOString();
    }
    if (due_date !== undefined && due_date) {
      updates.due_date = new Date(due_date).toISOString();
    }

    if (status !== undefined) {
      updates.status = status;
      if (status === "paid") {
        updates.paid_at = paid_at ? new Date(paid_at).toISOString() : existing.paid_at || new Date().toISOString();
      } else {
        updates.paid_at = null;
      }
    }

    if (notes !== undefined) {
      updates.notes = notes ? String(notes).trim() : null;
    }

    const [updated] = await projectDb("invoices")
      .where({ id: invoiceId, project_id: projectId })
      .update(updates)
      .returning("*");

    const summary = await recalculateProjectBillingBalance(projectId, true);
    revalidatePath("/pmt");
    revalidatePath(`/pmt/${guard.project.code}`);

    return NextResponse.json({
      success: true,
      message: "Invoice updated successfully",
      data: updated,
      summary,
    });
  } catch (error) {
    return serverError("invoices", error);
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const guard = await requireProjectCapability(id, "invoice.manage");
    if (!guard.ok) return guard.response;
    const projectId = guard.project.id;

    let invoiceId = req.nextUrl.searchParams.get("invoiceId");
    if (!invoiceId) {
      try {
        const body = await req.json();
        invoiceId = body?.invoiceId || null;
      } catch {
        invoiceId = null;
      }
    }

    if (!invoiceId) {
      return NextResponse.json({ success: false, error: "Missing invoiceId" }, { status: 400 });
    }

    const deleted = await projectDb("invoices")
      .where({ id: invoiceId, project_id: projectId })
      .delete();

    if (deleted === 0) {
      return NextResponse.json(
        { success: false, error: "That invoice does not belong to this project." },
        { status: 404 }
      );
    }

    const summary = await recalculateProjectBillingBalance(projectId, true);
    revalidatePath("/pmt");
    revalidatePath(`/pmt/${guard.project.code}`);

    return NextResponse.json({
      success: true,
      message: "Invoice deleted successfully",
      summary,
    });
  } catch (error) {
    return serverError("invoices", error);
  }
}
