"use client";

import { api } from "@onetool/backend/convex/_generated/api";
import type { Doc } from "@onetool/backend/convex/_generated/dataModel";
import { useQuery } from "convex/react";
import { formatDistanceToNow } from "date-fns";
import { AlertCircle, AlertTriangle, CheckCircle2 } from "lucide-react";
import { headerIconButtonClass } from "@/components/layout/header-icon-button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";

type Health = "operational" | "degraded" | "outage";

function statusMeta(status: string) {
	switch (status) {
		case "operational":
			return {
				dot: "bg-success",
				label: "Operational",
				text: "text-success-foreground",
			};
		case "degraded":
		case "partial_outage":
			return {
				dot: "bg-warning",
				label: "Degraded",
				text: "text-warning-foreground",
			};
		case "major_outage":
			return {
				dot: "bg-destructive",
				label: "Outage",
				text: "text-destructive-foreground",
			};
		default:
			return {
				dot: "bg-muted-foreground",
				label: "Unknown",
				text: "text-muted-foreground",
			};
	}
}

function getDisplayName(serviceName: string) {
	if (serviceName === "boldsign_esignature") return "E-Signature";
	return serviceName
		.replace(/_/g, " ")
		.replace(/\b\w/g, (l) => l.toUpperCase());
}

export function ServiceStatusBadge() {
	const services = useQuery(api.serviceStatus.getAll);

	if (!services || services.length === 0) return null;

	const operationalCount = services.filter(
		(s) => s.status === "operational",
	).length;
	const totalCount = services.length;

	const health: Health =
		operationalCount === totalCount
			? "operational"
			: operationalCount >= totalCount / 2
				? "degraded"
				: "outage";

	const theme = {
		operational: {
			dot: "bg-success",
			tile: "bg-success/10 text-success-foreground",
			icon: CheckCircle2,
			label: "All systems operational",
		},
		degraded: {
			dot: "bg-warning",
			tile: "bg-warning/10 text-warning-foreground",
			icon: AlertTriangle,
			label: `${operationalCount}/${totalCount} operational`,
		},
		outage: {
			dot: "bg-destructive",
			tile: "bg-destructive/10 text-destructive-foreground",
			icon: AlertCircle,
			label: `${operationalCount}/${totalCount} operational`,
		},
	}[health];

	const HealthIcon = theme.icon;

	return (
		<Popover>
			<PopoverTrigger
				render={
					<button
						type="button"
						aria-label={`Service status: ${theme.label}`}
						className={cn("relative", headerIconButtonClass)}
					/>
				}
			>
				<HealthIcon className="size-5" />
				{/* Status dot rides the icon's corner, like the bell's unread badge. */}
				<span className="absolute right-1 top-1 flex size-2">
					<span
						className={cn(
							"absolute inline-flex h-full w-full rounded-full opacity-75",
							theme.dot,
							health === "operational" && "motion-safe:animate-ping",
						)}
					/>
					<span
						className={cn(
							"relative inline-flex size-2 rounded-full ring-2 ring-sidebar",
							theme.dot,
						)}
					/>
				</span>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				sideOffset={10}
				className="w-80 rounded-lg border-border p-0 shadow-floating"
			>
				<div className="flex items-center gap-3 border-b border-border px-3 py-2">
					<span
						className={cn(
							"flex size-9 items-center justify-center rounded-full",
							theme.tile,
						)}
					>
						<HealthIcon className="size-5" />
					</span>
					<div className="min-w-0">
						<p className="text-sm font-semibold text-foreground">
							{theme.label}
						</p>
						<p className="text-xs text-muted-foreground">
							{operationalCount} of {totalCount} services online
						</p>
					</div>
				</div>
				<div className="p-2">
					{services.map((service) => (
						<ServiceStatusItem key={service._id} service={service} />
					))}
				</div>
			</PopoverContent>
		</Popover>
	);
}

function ServiceStatusItem({ service }: { service: Doc<"serviceStatus"> }) {
	const m = statusMeta(service.status);

	return (
		<div className="flex items-center justify-between gap-3 rounded-[4px] px-2 py-1.5">
			<div className="flex min-w-0 items-center gap-2.5">
				<span className={cn("size-2 shrink-0 rounded-full", m.dot)} />
				<span className="truncate text-sm font-medium text-foreground">
					{getDisplayName(service.serviceName)}
				</span>
			</div>
			<div className="flex shrink-0 items-center gap-2">
				<span className={cn("text-xs font-medium", m.text)}>{m.label}</span>
				<span className="text-[11px] text-muted-foreground">
					{formatDistanceToNow(service.lastChecked, { addSuffix: true })}
				</span>
			</div>
		</div>
	);
}
