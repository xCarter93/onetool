"use client";

import { api } from "@onetool/backend/convex/_generated/api";
import type { Doc, Id } from "@onetool/backend/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";
import {
	CheckCircle2,
	ExternalLink,
	FileText,
	Loader2,
	Lock,
	Mail,
	Receipt,
	XCircle,
} from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";

import {
	ActionButtonGroup,
	type RecordAction,
} from "@/components/domain/action-button-group";
import { StatusBadge } from "@/components/domain/status-badge";
import {
	Timeline,
	TimelineContent,
	TimelineIndicator,
	TimelineItem,
	TimelineSeparator,
	TimelineTitle,
} from "@/components/reui/timeline";
import {
	DetailDrawer,
	DrawerField,
	DrawerFieldGrid,
	DrawerSection,
	DrawerSkeleton,
	formatActivityTime,
} from "@/components/shared/detail-drawer";
import { EntityEmailModal } from "@/components/shared/email/entity-email-modal";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { useClientSendMeter } from "@/hooks/use-client-send-meter";
import { usePermissions } from "@/hooks/use-permissions";
import { useToast } from "@/hooks/use-toast";
import { convexErrorMessage } from "@/lib/convex-error";
import { todayUtcMidnightMs, utcMidnightMsToLocalDate } from "@/lib/dates";
import { formatCurrency } from "@/lib/money";

type QuoteStatus = Doc<"quotes">["status"];

const STATUS_LABEL: Record<QuoteStatus, string> = {
	draft: "Draft",
	sent: "Sent",
	approved: "Approved",
	declined: "Declined",
	expired: "Expired",
};

const STATUS_ORDER: QuoteStatus[] = [
	"draft",
	"sent",
	"approved",
	"declined",
	"expired",
];

function formatDate(ts: number | null | undefined): string {
	if (!ts) return "—";
	return new Date(ts).toLocaleDateString(undefined, {
		month: "short",
		day: "numeric",
		year: "numeric",
	});
}

/** Stored UTC-midnight calendar dates re-projected so the local render shows the right day. */
function formatCalendarDate(ts: number | null | undefined): string {
	if (!ts) return "—";
	return formatDate(utcMidnightMsToLocalDate(ts).getTime());
}

export interface QuoteDetailDrawerProps {
	quoteId: Id<"quotes"> | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}

export function QuoteDetailDrawer({
	quoteId,
	open,
	onOpenChange,
}: QuoteDetailDrawerProps) {
	const router = useRouter();
	const { can, isLoading: permissionsLoading } = usePermissions();
	const canModify = can("quotes", "modify");
	const showReadOnly = !permissionsLoading && !canModify;
	const toast = useToast();
	const updateQuote = useMutation(api.quotes.update);
	const createInvoice = useMutation(api.invoices.createFromQuote);
	const [converting, setConverting] = React.useState(false);
	const [emailOpen, setEmailOpen] = React.useState(false);

	const preview = useQuery(
		api.quotes.getPreview,
		quoteId ? { id: quoteId } : "skip",
	);

	// The email modal renders outside the drawer, so it would otherwise survive
	// a close or a swap to another quote.
	const openQuoteId = open ? quoteId : null;
	const [lastOpenQuoteId, setLastOpenQuoteId] = React.useState(openQuoteId);
	if (openQuoteId !== lastOpenQuoteId) {
		setLastOpenQuoteId(openQuoteId);
		setEmailOpen(false);
	}

	const loading = quoteId !== null && preview === undefined;
	const notFound = quoteId !== null && preview === null;
	const data = preview ?? null;
	const quote = data?.quote ?? null;

	const openRecord = () => {
		if (!quoteId) return;
		onOpenChange(false);
		router.push(`/quotes/${quoteId}`);
	};

	const setStatus = async (status: QuoteStatus) => {
		if (!quoteId) return;
		try {
			await updateQuote({ id: quoteId, status });
		} catch (err) {
			console.error("Failed to update quote status:", err);
			toast.error(
				"Couldn't update quote",
				convexErrorMessage(err, "Please try again."),
			);
		}
	};

	const convertToInvoice = async () => {
		if (!quoteId) return;
		setConverting(true);
		try {
			const invoiceId = await createInvoice({ quoteId });
			toast.success("Invoice created", "Converted from this quote.");
			onOpenChange(false);
			router.push(`/invoices/${invoiceId}`);
		} catch (err) {
			console.error("Failed to convert quote to invoice:", err);
			toast.error(
				"Couldn't convert quote",
				convexErrorMessage(err, "Please try again."),
			);
		} finally {
			setConverting(false);
		}
	};

	const eyebrow = quote?.quoteNumber ? `Quote #${quote.quoteNumber}` : "Quote";
	const title =
		quote?.title ||
		(quote?.quoteNumber
			? `#${quote.quoteNumber}`
			: loading
				? "Loading…"
				: "Quote");

	// Mirrors the backend's send guard (calendar-day comparison, so the final
	// valid day still sends) and the record header's disabled reason.
	const validUntilPassed =
		typeof quote?.validUntil === "number" &&
		quote.validUntil < todayUtcMidnightMs();

	// clientSends pre-flight: only a first send debits. firstSentAt is the
	// immutable debit key (sentAt clears on revert-to-draft); legacy rows have
	// sentAt without firstSentAt and resend free.
	const { exhausted: sendsExhausted, reason: sendsReason } =
		useClientSendMeter();
	const firstSendBlocked =
		sendsExhausted && !quote?.firstSentAt && !quote?.sentAt;
	const canDecide = quote?.status === "sent";
	const isApproved = quote?.status === "approved";
	const alreadyInvoiced = data?.hasInvoice === true;

	const recordActions: RecordAction[] = [
		{
			key: "open",
			label: "Open quote",
			icon: <ExternalLink className="size-3.5" />,
			variant: "default",
			slot: "start",
			onClick: openRecord,
		},
		{
			// Opens the send modal: portal template, custom email, or e-signature.
			// Stays visible on approved quotes so the e-signature route survives.
			key: "send-to-client",
			label:
				quote?.firstSentAt || quote?.sentAt
					? "Resend to client"
					: "Send to client",
			icon: <Mail className="size-3.5" />,
			variant: "outline",
			slot: "secondary",
			onClick: () => setEmailOpen(true),
			// The sends meter blocks emailing inside the modal, not here: an
			// exhausted meter must not also cut off the e-signature route.
			// The modal needs the client record, so stay disabled until it loads.
			disabled: !can("quotes", "modify") || validUntilPassed || !data?.client,
			disabledReason: validUntilPassed
				? "Extend the valid-until date on the quote first"
				: undefined,
		},
		{
			// TODO(reui-rebuild): success button intent mapped to default
			key: "approve",
			label: "Approve",
			icon: <CheckCircle2 className="size-3.5" />,
			variant: "default",
			slot: "start",
			onClick: () => void setStatus("approved"),
			disabled: !can("quotes", "modify"),
			hidden: !canDecide,
		},
		{
			key: "convert",
			label: alreadyInvoiced ? "Invoice created" : "Convert to invoice",
			loadingLabel: "Converting…",
			icon: <Receipt className="size-3.5" />,
			variant: "default",
			slot: "start",
			onClick: convertToInvoice,
			disabled: !can("invoices", "modify") || alreadyInvoiced,
			loading: converting,
			hidden: !isApproved,
		},
		{
			key: "decline",
			label: "Decline",
			icon: <XCircle className="size-3.5" />,
			variant: "destructive",
			slot: "end",
			onClick: () => void setStatus("declined"),
			disabled: !can("quotes", "modify"),
			hidden: !canDecide,
		},
	];

	return (
		<>
			<DetailDrawer
				open={open}
				onOpenChange={onOpenChange}
				eyebrow={eyebrow}
				icon={
					<span className="bg-primary/10 text-primary flex size-7 shrink-0 items-center justify-center rounded-md">
						<FileText className="size-4" />
					</span>
				}
				title={title}
				badge={
					<>
						{quote ? (
							<StatusBadge status={quote.status} size="lg">
								{STATUS_LABEL[quote.status]}
							</StatusBadge>
						) : null}
						{showReadOnly ? (
							<Badge variant="secondary" className="gap-1">
								<Lock className="h-3 w-3" />
								Read Only
							</Badge>
						) : null}
					</>
				}
				description={
					data
						? `${data.client?.companyName ?? "No client"} · ${
								data.project?.title ?? "No project"
							}`
						: undefined
				}
				actions={quote ? <ActionButtonGroup actions={recordActions} /> : null}
			>
				{loading ? (
					<DrawerSkeleton />
				) : notFound ? (
					<p className="text-muted-foreground p-5 text-sm">Quote not found</p>
				) : !data || !quote ? (
					<DrawerSkeleton />
				) : (
					<>
						{/* Total hero */}
						<DrawerSection>
							<div className="flex items-end justify-between gap-3">
								<div className="flex flex-col">
									<span className="text-muted-foreground text-xs">Total</span>
									<span className="text-foreground text-3xl font-semibold tabular-nums">
										{formatCurrency(data.totals.total)}
									</span>
								</div>
								<StatusBadge status={quote.status} size="lg">
									{STATUS_LABEL[quote.status]}
								</StatusBadge>
							</div>
							<span className="text-muted-foreground text-xs">
								Subtotal {formatCurrency(data.totals.subtotal)} · Tax{" "}
								{formatCurrency(data.totals.taxAmount)}
							</span>
						</DrawerSection>

						{/* Status control */}
						<DrawerSection label="Status">
							<StatusControl
								key={quote.status}
								quoteId={quote._id}
								currentStatus={quote.status}
								canModify={canModify}
							/>
						</DrawerSection>

						{/* Line items (top 3) */}
						<DrawerSection label="Line items">
							{data.lineItems.length ? (
								<div className="flex flex-col gap-2.5">
									{data.lineItems.slice(0, 3).map((li) => (
										<div
											key={li._id}
											className="flex items-start justify-between gap-3"
										>
											<div className="flex min-w-0 flex-col">
												<span className="text-foreground truncate text-sm font-medium">
													{li.description}
												</span>
												<span className="text-muted-foreground text-xs">
													{li.quantity} {li.unit} × {formatCurrency(li.rate)}
												</span>
											</div>
											<span className="text-foreground shrink-0 text-sm font-medium tabular-nums">
												{formatCurrency(li.amount)}
											</span>
										</div>
									))}
									{data.lineItems.length > 3 ? (
										<span className="text-muted-foreground text-xs">
											+{data.lineItems.length - 3} more
										</span>
									) : null}
								</div>
							) : (
								<p className="text-muted-foreground text-sm">No line items</p>
							)}
						</DrawerSection>

						{/* Details */}
						<DrawerSection label="Details">
							<DrawerFieldGrid>
								<DrawerField label="Client">
									{data.client?.companyName ?? "—"}
								</DrawerField>
								<DrawerField label="Project">
									{data.project?.title ?? "—"}
								</DrawerField>
								<DrawerField label="Valid Until">
									{formatCalendarDate(quote.validUntil)}
								</DrawerField>
								{quote.sentAt ? (
									<DrawerField label="Sent">
										{formatDate(quote.sentAt)}
									</DrawerField>
								) : null}
								{quote.approvedAt ? (
									<DrawerField label="Approved">
										{formatDate(quote.approvedAt)}
									</DrawerField>
								) : null}
							</DrawerFieldGrid>
						</DrawerSection>

						{/* Activity (last 7 days) */}
						<DrawerSection label="Activity">
							{data.activities.length ? (
								<Timeline defaultValue={data.activities.length}>
									{data.activities.map((activity, index) => (
										<TimelineItem
											key={activity._id}
											step={index + 1}
											className="pb-5! last:pb-0!"
										>
											<TimelineSeparator className="bg-border!" />
											<TimelineIndicator className="bg-primary size-2.5! border-primary!" />
											<TimelineTitle className="text-foreground text-sm font-normal leading-snug">
												{activity.description}
											</TimelineTitle>
											<TimelineContent className="text-xs">
												{formatActivityTime(activity.timestamp)} ·{" "}
												{activity.userName}
											</TimelineContent>
										</TimelineItem>
									))}
								</Timeline>
							) : (
								<p className="text-muted-foreground text-sm">
									No activity in the last 7 days
								</p>
							)}
						</DrawerSection>
					</>
				)}
			</DetailDrawer>
			{quote && data?.client ? (
				<EntityEmailModal
					open={emailOpen}
					onOpenChange={setEmailOpen}
					entity={{
						type: "quote",
						id: quote._id,
						number: quote.quoteNumber ?? undefined,
						title: quote.title ?? undefined,
						clientId: data.client._id,
						total: data.totals.total,
						dateStamp: quote.validUntil ?? undefined,
						firstSentAt: quote.firstSentAt ?? undefined,
						sentAt: quote.sentAt ?? undefined,
					}}
					onNavigateToSignature={() => {
						onOpenChange(false);
						router.push(`/quotes/${quote._id}/sign`);
					}}
					emailDisabledReason={
						isApproved
							? "This quote is already approved. Convert it to an invoice instead."
							: firstSendBlocked
								? sendsReason
								: undefined
					}
				/>
			) : null}
		</>
	);
}

/**
 * Status Select with a save-when-dirty button. State initializes from the
 * quote's current status; the parent keys this by status so it re-seeds after
 * a save, and the Sheet unmounts it on close so it re-seeds on reopen.
 */
function StatusControl({
	quoteId,
	currentStatus,
	canModify,
}: {
	quoteId: Id<"quotes">;
	currentStatus: QuoteStatus;
	canModify: boolean;
}) {
	const updateQuote = useMutation(api.quotes.update);
	const toast = useToast();
	const [status, setStatus] = React.useState<QuoteStatus>(currentStatus);
	const [saving, setSaving] = React.useState(false);
	const dirty = status !== currentStatus;

	const handleSave = async () => {
		if (!dirty) return;
		setSaving(true);
		try {
			await updateQuote({ id: quoteId, status });
		} catch (err) {
			console.error("Failed to update quote status:", err);
			// The write was rejected, so drop the picker back to the stored status.
			setStatus(currentStatus);
			toast.error(
				"Couldn't update quote",
				convexErrorMessage(err, "Please try again."),
			);
		} finally {
			setSaving(false);
		}
	};

	return (
		<>
			<div className="flex items-center gap-2">
				<Select
					value={status}
					onValueChange={(v) => setStatus(v as QuoteStatus)}
					disabled={!canModify}
				>
					<SelectTrigger className="h-9 flex-1">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{STATUS_ORDER.map((s) => (
							<SelectItem key={s} value={s}>
								{STATUS_LABEL[s]}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				{dirty ? (
					<Button size="sm" disabled={saving} onClick={handleSave}>
						{saving && <Loader2 className="h-4 w-4 animate-spin" />}
						{saving ? "Saving…" : "Save"}
					</Button>
				) : null}
			</div>
			{dirty ? (
				<p className="text-warning text-xs">Unsaved status change</p>
			) : null}
		</>
	);
}
