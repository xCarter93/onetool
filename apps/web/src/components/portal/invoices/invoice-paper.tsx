"use client";

import { deriveInvoiceDisplayPricing } from "@onetool/backend/pdf/invoicePricing";
import { formatBillingPeriod } from "@onetool/backend/pdf/recurringAgreementFormat";
import Image from "next/image";
import type { ReactNode } from "react";
import { StatusBadge, type StatusRole } from "@/components/domain/status-badge";
import { Card, CardContent } from "@/components/ui/card";
import { Item, ItemMedia } from "@/components/ui/item";
import { Separator } from "@/components/ui/separator";
import { formatDate, formatMoney } from "@/lib/portal/format";
import { cn } from "@/lib/utils";
import { TotalsBreakdown } from "../totals-breakdown";

export type InvoiceDisplayStatus =
	"awaiting" | "partial" | "paid" | "overdue" | "refunded";

// Single source of truth for portal invoice status colors/labels — the list
// view imports these so list and detail never disagree. The portal's status
// vocabulary is its own; only the roles come from the app's status palette.
export const INVOICE_STATUS_ROLE: Record<InvoiceDisplayStatus, StatusRole> = {
	paid: "success",
	partial: "warning",
	overdue: "danger",
	awaiting: "info",
	// Terminal and not the client's problem to solve — danger would read as
	// something they must act on. Matches StatusBadge's canonical refunded role.
	refunded: "neutral",
};

/**
 * The portal's payment roll-up, mirroring PortalPaymentSummary in
 * packages/backend/convex/portal/invoices.ts. Declared once here so the list
 * and detail mirrors can't drift apart on the status vocabulary.
 */
export interface PortalPaymentSummary {
	totalPaid: number;
	totalRemaining: number;
	displayStatus: InvoiceDisplayStatus;
	isLegacy: boolean;
	installmentCount: number;
	hasPayableRow: boolean;
}

export const INVOICE_STATUS_LABEL: Record<InvoiceDisplayStatus, string> = {
	paid: "Paid",
	partial: "Partially paid",
	overdue: "Overdue",
	awaiting: "Awaiting payment",
	refunded: "Refunded",
};

export interface InvoicePaperLineItem {
	_id?: string;
	description: string;
	quantity: number;
	unitPrice: number;
	total: number;
	sortOrder: number;
}

export interface InvoicePaperInvoice {
	invoiceNumber: string;
	issuedDate: number;
	dueDate: number;
	subtotal: number;
	taxAmount: number | null;
	// Pricing-mode fields — discountAmount is a PERCENT when quote-style pricing
	// is on and discountType is "percentage". Optional so older callers still
	// type-check; absent means legacy (flat dollar) pricing.
	discountEnabled?: boolean | null;
	discountAmount: number | null;
	discountType?: "percentage" | "fixed" | null;
	taxEnabled?: boolean | null;
	taxRate?: number | null;
	total: number;
	paidAt: number | null;
	recurringBillingPeriod?: string | null;
}

export interface InvoicePaperPaymentSummary {
	totalPaid: number;
	totalRemaining: number;
	installmentCount: number;
}

export interface InvoicePaperProps {
	invoice: InvoicePaperInvoice;
	lineItems: InvoicePaperLineItem[];
	businessName: string;
	businessLogoUrl: string | null;
	clientName: string;
	clientEmail: string;
	displayStatus: InvoiceDisplayStatus;
	paymentSummary: InvoicePaperPaymentSummary;
	/** Installment list + Stripe pay surface (desktop) — mounted unchanged. */
	paySlot: ReactNode;
	invoiceGroups?: Array<{
		sourceProjectId: string;
		projectTitle: string;
		sourceQuoteId: string;
		quoteNumber?: string;
		agreementReference?: string;
		serviceDate: number;
		property?: { name?: string; address: string };
		subtotal: number;
		discountAmount: number;
		taxAmount: number;
		total: number;
		sortOrder: number;
	}>;
}

export function InvoicePaper({
	invoice,
	lineItems,
	businessName,
	businessLogoUrl,
	clientName,
	clientEmail,
	displayStatus,
	paymentSummary,
	paySlot,
	invoiceGroups,
}: InvoicePaperProps) {
	// Mode-aware: a quote-style percentage discount stores the RATE, not dollars.
	const displayPricing = deriveInvoiceDisplayPricing(invoice);
	const heroIsPaid = displayStatus === "paid";
	const heroLabel = heroIsPaid ? "Total paid" : "Total due";
	const heroAmount = heroIsPaid ? invoice.total : paymentSummary.totalRemaining;
	const showProgress =
		!heroIsPaid &&
		paymentSummary.totalPaid > 0 &&
		paymentSummary.installmentCount > 1;

	return (
		<Card data-portal-paper-invoice className="mx-auto w-full">
			<CardContent>
				<div className="grid grid-cols-1 gap-8 md:grid-cols-[minmax(0,28rem)_minmax(0,1fr)] md:gap-10">
					{/* Sidebar: brand + status, hero total, metadata, pay surface */}
					<aside className="flex flex-col gap-5 md:border-r md:border-border md:pr-8">
						<div className="flex items-center justify-between gap-3">
							<div className="flex min-w-0 items-center gap-3">
								<Item
									variant="muted"
									size="sm"
									className="size-9 shrink-0 items-center justify-center overflow-hidden rounded-md p-0"
									aria-hidden="true"
								>
									<ItemMedia variant="image" className="size-full">
										{businessLogoUrl ? (
											<Image
												src={businessLogoUrl}
												alt=""
												width={36}
												height={36}
												className="size-full object-contain"
												unoptimized
											/>
										) : null}
									</ItemMedia>
								</Item>
								<span className="truncate text-[15px] font-semibold text-foreground">
									{businessName}
								</span>
							</div>
							<StatusBadge role={INVOICE_STATUS_ROLE[displayStatus]}>
								{INVOICE_STATUS_LABEL[displayStatus]}
							</StatusBadge>
						</div>

						<div className="flex flex-col gap-1.5">
							<span className="text-xs font-semibold uppercase tracking-[0.2em] text-muted-foreground">
								{heroLabel}
							</span>
							<span className="text-4xl leading-none font-bold tracking-tight tabular-nums text-foreground md:text-5xl">
								{formatMoney(heroAmount)}
							</span>
							{heroIsPaid && invoice.paidAt ? (
								<span className="text-xs text-muted-foreground">
									on {formatDate(invoice.paidAt)}
								</span>
							) : null}
						</div>

						<Separator />

						<div className="flex flex-col gap-4">
							<MetaSection label="Invoice">
								<p className="font-mono text-[15px] tabular-nums text-foreground">
									#{invoice.invoiceNumber}
								</p>
							</MetaSection>
							<MetaSection label="Issued">
								<p className="text-[15px] font-medium text-foreground">
									{formatDate(invoice.issuedDate)}
								</p>
							</MetaSection>
							<MetaSection label="Due">
								<p className="text-[15px] font-medium text-foreground">
									{formatDate(invoice.dueDate)}
								</p>
							</MetaSection>
							<MetaSection label="Bill To">
								<p className="text-[15px] font-medium text-foreground">
									{clientName}
								</p>
								{clientEmail ? (
									<p className="text-xs text-muted-foreground">{clientEmail}</p>
								) : null}
							</MetaSection>
							{showProgress ? (
								<MetaSection label="Payment Progress">
									<p className="text-[15px] font-medium text-foreground">
										{formatMoney(paymentSummary.totalPaid)} paid
									</p>
									<p className="text-xs text-muted-foreground">
										{formatMoney(paymentSummary.totalRemaining)} remaining
									</p>
								</MetaSection>
							) : null}
						</div>

						<Separator />

						{paySlot}
					</aside>

					{/* Main: line items + totals */}
					<div className="flex min-w-0 flex-col gap-6">
						{invoiceGroups && invoiceGroups.length > 0 ? (
							<section className="space-y-3">
								<h2 className="text-xs font-semibold uppercase tracking-[0.2em] text-muted-foreground">
									Covered visits
									{invoice.recurringBillingPeriod
										? ` for ${formatBillingPeriod(invoice.recurringBillingPeriod)}`
										: ""}
								</h2>
								<div className="divide-y divide-border border-y border-border">
									{invoiceGroups.map((group) => (
										<div key={group.sourceProjectId} className="space-y-2 py-4">
											<div>
												<p className="font-semibold text-foreground">
													{group.projectTitle}
												</p>
												<p className="text-sm text-muted-foreground">
													Service date {formatDate(group.serviceDate)}
												</p>
												{group.property && (
													<p className="text-sm text-muted-foreground">
														{[group.property.name, group.property.address]
															.filter(Boolean)
															.join(", ")}
													</p>
												)}
												<p className="text-sm text-muted-foreground">
													Quote {group.quoteNumber ?? group.sourceQuoteId}
													{group.agreementReference
														? `, agreement ${group.agreementReference}`
														: ""}
												</p>
											</div>
											<dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm tabular-nums sm:grid-cols-4">
												<div>
													<dt className="text-muted-foreground">Subtotal</dt>
													<dd>{formatMoney(group.subtotal)}</dd>
												</div>
												<div>
													<dt className="text-muted-foreground">Discount</dt>
													<dd>-{formatMoney(group.discountAmount)}</dd>
												</div>
												<div>
													<dt className="text-muted-foreground">Tax</dt>
													<dd>{formatMoney(group.taxAmount)}</dd>
												</div>
												<div>
													<dt className="text-muted-foreground">Visit total</dt>
													<dd className="font-semibold">
														{formatMoney(group.total)}
													</dd>
												</div>
											</dl>
										</div>
									))}
								</div>
							</section>
						) : null}
						<div className="flex flex-col gap-4">
							<div className="flex items-baseline justify-between gap-3">
								<span className="text-xs font-semibold uppercase tracking-[0.2em] text-muted-foreground">
									Line Items
								</span>
								<span className="text-xs text-muted-foreground">
									{lineItems.length} {lineItems.length === 1 ? "item" : "items"}
								</span>
							</div>
							<div className="flex flex-col divide-y divide-border">
								{lineItems.map((li, i) => (
									<LineItemRow
										key={li._id ?? i}
										item={li}
										isFirst={i === 0}
										isLast={i === lineItems.length - 1}
									/>
								))}
							</div>
						</div>

						<Separator />

						<TotalsBreakdown
							subtotal={invoice.subtotal}
							discount={displayPricing.discountDollars}
							discountLabel={displayPricing.discountLabel}
							tax={displayPricing.taxDollars}
							taxLabel={displayPricing.taxLabel}
							total={invoice.total}
							className="sm:ml-auto sm:w-80"
						/>
					</div>
				</div>
			</CardContent>
		</Card>
	);
}

function MetaSection({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	return (
		<div className="flex flex-col gap-1">
			<span className="text-[0.6875rem] font-semibold uppercase tracking-[0.22em] text-muted-foreground">
				{label}
			</span>
			<div className="flex flex-col gap-0.5">{children}</div>
		</div>
	);
}

function LineItemRow({
	item,
	isFirst,
	isLast,
}: {
	item: InvoicePaperLineItem;
	isFirst: boolean;
	isLast: boolean;
}) {
	return (
		<div
			className={cn(
				"flex items-start justify-between gap-4",
				isFirst ? "pt-0" : "pt-4",
				isLast ? "pb-0" : "pb-4",
			)}
		>
			<div className="min-w-0 flex-1">
				<p className="text-[15px] font-semibold text-foreground">
					{item.description}
				</p>
				<p className="mt-0.5 text-xs text-muted-foreground">
					Qty {item.quantity} · {formatMoney(item.unitPrice)} each
				</p>
			</div>
			<span className="shrink-0 text-[15px] font-semibold tabular-nums text-foreground">
				{formatMoney(item.total)}
			</span>
		</div>
	);
}
