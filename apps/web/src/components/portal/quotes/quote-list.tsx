"use client";

/**
 * QuoteList — portal-facing quote index. ReUI Frame + DataGrid treatment
 * (matches apps/web/src/app/(workspace)/quotes/page.tsx). Search + filter
 * chips + a prebuilt TanStack table. Row click navigates to the detail page;
 * the action link uses stopPropagation so it does not double-fire navigation.
 */

import { type ColumnDef, useTable } from "@tanstack/react-table";
import { ArrowRight, Search } from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { EmptyState } from "@/components/domain/empty-state";
import { StatusBadge } from "@/components/domain/status-badge";
import { Badge } from "@/components/reui/badge";
import {
	DataGrid,
	DataGridContainer,
	type DataGridFeatures,
	dataGridFeatures,
} from "@/components/reui/data-grid/data-grid";
import { DataGridTable } from "@/components/reui/data-grid/data-grid-table";
import {
	Frame,
	FrameDescription,
	FrameHeader,
	FramePanel,
	FrameTitle,
} from "@/components/reui/frame";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { formatDate, formatMoney } from "@/lib/portal/format";
import {
	type GroupedQuoteRow,
	groupRecurringAgreementQuotes,
	rowMatchesStatus,
} from "./quote-list-grouping";
import {
	describeRecurringChange,
	type PortalRecurringAgreement,
} from "./recurring-change";

export { groupRecurringAgreementQuotes } from "./quote-list-grouping";

type QuoteStatus = "sent" | "approved" | "declined" | "expired";

// Mirror of the api.portal.quotes.list item shape — data is fetched
// server-side in quotes/page.tsx (same pattern as the invoice list).
export interface QuoteListRow {
	_id: string;
	quoteNumber?: string;
	title?: string;
	status: QuoteStatus;
	sentAt?: number;
	validUntil?: number;
	total: number;
	approvedAt?: number;
	declinedAt?: number;
	recurringAgreement?: PortalRecurringAgreement | null;
}

type QuoteRow = GroupedQuoteRow<QuoteListRow>;

const isAgreementRow = (row: QuoteRow) =>
	Boolean(row.coveredVisits?.length || row.recurringAgreement?.isAgreement);

type Filter = "all" | QuoteStatus;

const FILTERS: Array<{ value: Filter; label: string }> = [
	{ value: "all", label: "All" },
	{ value: "sent", label: "Awaiting decision" },
	{ value: "approved", label: "Accepted" },
	{ value: "declined", label: "Declined" },
	{ value: "expired", label: "Expired" },
];

const STATUS_LABEL: Record<QuoteStatus, string> = {
	sent: "Awaiting decision",
	approved: "Accepted",
	declined: "Declined",
	expired: "Expired",
};

function expiryLineFor(q: QuoteListRow): string {
	if (q.status === "sent" && q.validUntil)
		return `Expires ${formatDate(q.validUntil)}`;
	if (q.status === "approved" && q.approvedAt)
		return `Approved ${formatDate(q.approvedAt)}`;
	if (q.status === "declined" && q.declinedAt)
		return `Declined ${formatDate(q.declinedAt)}`;
	if (q.status === "expired")
		return q.validUntil ? `Expired ${formatDate(q.validUntil)}` : "Expired";
	return "";
}

function createColumns(
	clientPortalId: string,
): ColumnDef<DataGridFeatures, QuoteRow>[] {
	const quoteHref = (quoteId: string) =>
		`/portal/c/${clientPortalId}/quotes/${quoteId}` as Route;
	return [
		{
			accessorKey: "quoteNumber",
			header: "Quote",
			cell: ({ row }) => (
				<span className="font-semibold text-primary tabular-nums">
					{(row.original.coveredVisits?.length
						? row.original.recurringAgreement?.reference
						: undefined) ??
						row.original.quoteNumber ??
						"—"}
				</span>
			),
		},
		{
			accessorKey: "sentAt",
			header: "Sent",
			cell: ({ row }) => (
				<span className="text-muted-foreground">
					{formatDate(row.original.sentAt)}
				</span>
			),
		},
		{
			accessorKey: "title",
			header: "For",
			cell: ({ row }) => {
				const visits = row.original.coveredVisits;
				const change = describeRecurringChange(row.original.recurringAgreement);
				return (
					<div>
						<span className="font-medium text-foreground">
							{row.original.title ??
								(visits?.length ? "Recurring agreement" : "Quote")}
						</span>
						{change ? (
							<div className="mt-1 space-y-1">
								<Badge variant="warning-light" className="w-fit">
									{change.label}
								</Badge>
								<p className="text-xs text-muted-foreground">{change.detail}</p>
							</div>
						) : null}
						{visits?.length ? (
							<div className="mt-1 space-y-0.5 text-xs text-muted-foreground">
								<p>
									{visits.length} covered{" "}
									{visits.length === 1 ? "visit" : "visits"}
								</p>
								{visits.slice(0, 3).map((visit) => (
									<p
										key={visit._id}
										className="flex flex-wrap items-center gap-1.5"
									>
										<Link
											href={quoteHref(visit._id)}
											onClick={(e) => e.stopPropagation()}
											onKeyDown={(e) => e.stopPropagation()}
											className="rounded-sm underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
										>
											{formatDate(visit.recurringAgreement?.serviceDate)}
											{visit.title ? `, ${visit.title}` : ""}
										</Link>
										{visit.status !== "approved" ? (
											<StatusBadge
												status={visit.status}
												appearance="soft"
												size="sm"
											>
												{STATUS_LABEL[visit.status]}
											</StatusBadge>
										) : null}
									</p>
								))}
								{visits.length > 3 ? (
									<p>And {visits.length - 3} more covered visits</p>
								) : null}
							</div>
						) : null}
					</div>
				);
			},
		},
		{
			accessorKey: "status",
			header: "Status",
			cell: ({ row }) => {
				const q = row.original;
				const expiryLine = expiryLineFor(q);
				return (
					<div>
						<StatusBadge status={q.status} appearance="soft">
							{STATUS_LABEL[q.status]}
						</StatusBadge>
						{expiryLine && (
							<div className="mt-1 text-xs text-muted-foreground">
								{expiryLine}
							</div>
						)}
					</div>
				);
			},
		},
		{
			accessorKey: "total",
			header: () => <div className="text-right">Total</div>,
			cell: ({ row }) => (
				<div className="text-right">
					<div className="font-semibold tabular-nums">
						{formatMoney(row.original.total)}
					</div>
					{isAgreementRow(row.original) ? (
						<div className="text-xs text-muted-foreground">per visit</div>
					) : null}
				</div>
			),
		},
		{
			id: "actions",
			header: "",
			cell: ({ row }) => {
				const q = row.original;
				if (q.synthetic) return null;
				const href = quoteHref(q._id);
				const isPending = q.status === "sent";
				return (
					<div
						className="flex items-center justify-end"
						onClick={(e) => e.stopPropagation()}
					>
						<Link
							href={href}
							onKeyDown={(e) => e.stopPropagation()}
							className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors duration-200 ${
								isPending
									? "bg-primary text-primary-foreground hover:bg-primary/90"
									: "text-muted-foreground hover:bg-muted hover:text-foreground"
							}`}
						>
							{isPending ? "Review" : "View"}
							{isPending && (
								<ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
							)}
						</Link>
					</div>
				);
			},
		},
	];
}

export interface QuoteListProps {
	businessName: string;
	quotes: QuoteListRow[];
}

export function QuoteList({ businessName, quotes }: QuoteListProps) {
	const params = useParams<{ clientPortalId: string }>();
	const router = useRouter();
	const clientPortalId = params?.clientPortalId ?? "";

	const [search, setSearch] = useState("");
	const [filter, setFilter] = useState<Filter>("all");

	const groupedQuotes = useMemo(
		() => groupRecurringAgreementQuotes(quotes),
		[quotes],
	);
	const filtered = useMemo(() => {
		const q = search.trim().toLowerCase();
		return groupedQuotes.filter((row) => {
			if (filter !== "all" && !rowMatchesStatus(row, filter)) return false;
			if (!q) return true;
			const haystack = [
				row.title ?? "",
				row.quoteNumber ?? "",
				row.recurringAgreement?.reference ?? "",
				...(row.coveredVisits ?? []).map((visit) => visit.title ?? ""),
			]
				.join(" ")
				.toLowerCase();
			return haystack.includes(q);
		});
	}, [groupedQuotes, search, filter]);

	const isEmpty = groupedQuotes.length === 0;
	const isFilterEmpty = !isEmpty && filtered.length === 0;
	const pendingChanges = useMemo(
		() =>
			groupedQuotes.flatMap((row) => {
				const change =
					row.status === "sent" && !row.synthetic
						? describeRecurringChange(row.recurringAgreement)
						: null;
				return change ? [{ row, change }] : [];
			}),
		[groupedQuotes],
	);

	const columns = useMemo(
		() => createColumns(clientPortalId),
		[clientPortalId],
	);

	const table = useTable({
		features: dataGridFeatures,
		data: filtered,
		columns,
		// No pagination UI; stops the bundled paginatedRowModel truncating at 10 rows.
		manualPagination: true,
	});

	return (
		<div>
			<header className="flex flex-col gap-1">
				<p className="text-xs font-semibold uppercase tracking-[0.14em] text-primary">
					{businessName}
				</p>
				<h1 className="text-[30px] font-semibold leading-[1.15] tracking-[-0.02em]">
					Quotes
				</h1>
				<p className="text-sm text-muted-foreground">
					Estimates from {businessName} — review, accept, or decline.
				</p>
			</header>

			{pendingChanges.length > 0 ? (
				<Alert role="note" className="mt-6">
					<AlertTitle>
						{pendingChanges.length === 1
							? "A change to your recurring service needs your decision"
							: `${pendingChanges.length} changes to your recurring service need your decision`}
					</AlertTitle>
					<AlertDescription>
						<ul className="space-y-1">
							{pendingChanges.map(({ row, change }) => (
								<li key={row._id}>
									<Link
										href={
											`/portal/c/${clientPortalId}/quotes/${row._id}` as Route
										}
									>
										{row.quoteNumber ?? "Quote"}: {change.label}
									</Link>
								</li>
							))}
						</ul>
					</AlertDescription>
				</Alert>
			) : null}

			<Frame className="mt-6">
				<FrameHeader className="flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
					<div className="flex flex-col gap-0.5">
						<FrameTitle className="text-base">Quotes</FrameTitle>
						<FrameDescription>Search and filter your quotes</FrameDescription>
					</div>
					<div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
						<div className="relative w-full sm:w-64">
							<Search
								className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
								aria-hidden="true"
							/>
							<Input
								type="search"
								value={search}
								onChange={(e) => setSearch(e.target.value)}
								placeholder="Search quotes…"
								aria-label="Search quotes"
								className="pl-9"
								style={{ height: 44, fontSize: 16 }}
							/>
						</div>
						<div className="flex flex-wrap gap-1.5">
							{FILTERS.map((f) => {
								const active = filter === f.value;
								return (
									<button
										key={f.value}
										type="button"
										onClick={() => setFilter(f.value)}
										aria-pressed={active}
										className={`rounded-lg border px-3 py-1.5 text-[13px] font-medium transition-colors duration-200 ${
											active
												? "border-primary bg-primary text-primary-foreground"
												: "border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground"
										}`}
									>
										{f.label}
									</button>
								);
							})}
						</div>
					</div>
				</FrameHeader>

				<DataGrid
					table={table}
					recordCount={filtered.length}
					isLoading={false}
					onRowClick={(row) => {
						if (row.synthetic) return;
						router.push(`/portal/c/${clientPortalId}/quotes/${row._id}`);
					}}
					emptyMessage="No quotes match your filters."
					tableLayout={{ width: "auto", headerBackground: true }}
				>
					<FramePanel className="p-0">
						{isEmpty ? (
							<EmptyState
								size="md"
								illustration="quotes-none"
								title="No quotes yet"
								description={`When ${businessName} sends you a quote, it will show up here.`}
							/>
						) : isFilterEmpty ? (
							<EmptyState
								size="md"
								illustration="no-filter-match"
								title="Nothing here right now"
								description="Try a different filter, or clear the search."
							/>
						) : (
							<div className="overflow-x-auto">
								<DataGridContainer>
									<DataGridTable />
								</DataGridContainer>
							</div>
						)}
					</FramePanel>
				</DataGrid>
			</Frame>
		</div>
	);
}
