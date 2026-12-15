"use client";

import type { Doc } from "@onetool/backend/convex/_generated/dataModel";
import { FETCH_SCAN_CEILING } from "@onetool/backend/convex/lib/workflowTypes";
import type { Node } from "@xyflow/react";
import {
	AlertTriangle,
	CheckCircle2,
	ChevronRight,
	CircleSlash,
	Crosshair,
	Loader2,
	XCircle,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/reui/badge";
import { Button } from "@/components/ui/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { ACTION_META } from "../../lib/action-meta";
import { TRIGGER_NODE_ID } from "../../lib/flow-adapter";
import type { ActionNodeConfig } from "../../lib/node-types";
import { formatDuration } from "../../lib/run-format";

type ExecutedNode = Doc<"workflowExecutions">["nodesExecuted"][number];

const NODE_TYPE_LABELS: Record<string, string> = {
	trigger: "Trigger",
	condition: "Condition",
	action: "Action",
	fetch_records: "Fetch records",
	loop: "Loop",
	aggregate: "Aggregate",
	adjust_time: "Adjust time",
	delay: "Delay",
	delay_until: "Delay until",
	end: "End",
};

/**
 * Executed node ids map onto canvas node ids; the trigger is the fixed id.
 * Every action node's `data.nodeType` is the generic "action" — the action
 * subtype (Update Record, Send Email, ...) lives on `data.config.action.type`,
 * so it's resolved through ACTION_META rather than NODE_TYPE_LABELS.
 */
function resolveLabel(nodeId: string, rfNodes: Node[]): string {
	if (nodeId === TRIGGER_NODE_ID) return "Trigger";
	const node = rfNodes.find((n) => n.id === nodeId);
	const data = node?.data as Record<string, unknown> | undefined;
	const nt = data?.nodeType as string | undefined;
	if (nt === "action") {
		const config = data?.config as ActionNodeConfig | undefined;
		if (config) return ACTION_META[config.action.type].name;
		return NODE_TYPE_LABELS.action;
	}
	if (nt) return NODE_TYPE_LABELS[nt] ?? nt;
	// Node was edited away after this run — keep it in the list, no canvas ring.
	return "Removed step";
}

const RESULT_ICON: Record<ExecutedNode["result"], ReactNode> = {
	success: <CheckCircle2 className="size-3.5 text-success-foreground" />,
	failed: <XCircle className="size-3.5 text-danger-foreground" />,
	skipped: <CircleSlash className="size-3.5 text-muted-foreground" />,
	running: <Loader2 className="size-3.5 animate-spin text-primary" />,
};

// Worst-outcome ranking for a loop iteration's group icon — mirrors the
// failure-wins merge in lib/run-status.ts, over the raw executed-entry result.
const RESULT_RANK: Record<ExecutedNode["result"], number> = {
	failed: 3,
	running: 2,
	success: 1,
	skipped: 0,
};

function worstResult(
	results: ExecutedNode["result"][],
): ExecutedNode["result"] {
	return results.reduce((worst, r) =>
		RESULT_RANK[r] > RESULT_RANK[worst] ? r : worst,
	);
}

/** One rendered row: a plain step, or a run of consecutive entries from the
 * same loop iteration collapsed into a group. */
type TimelineRow =
	| { kind: "entry"; index: number }
	| {
			kind: "group";
			key: string;
			label: string;
			worst: ExecutedNode["result"];
			indexes: number[];
	  };

/**
 * Consecutive entries sharing loopNodeId+loopIndex collapse into one
 * iteration group so a mid-loop failure can be traced to its record.
 * Everything else (trigger, fetch, the loop node's own summary entry,
 * post-loop steps) has no loopNodeId and stays a flat top-level row.
 */
function groupEntries(entries: ExecutedNode[]): TimelineRow[] {
	const rows: TimelineRow[] = [];
	let i = 0;
	while (i < entries.length) {
		const entry = entries[i];
		if (entry.loopNodeId != null && entry.loopIndex != null) {
			const { loopNodeId, loopIndex } = entry;
			const indexes: number[] = [];
			let j = i;
			while (
				j < entries.length &&
				entries[j].loopNodeId === loopNodeId &&
				entries[j].loopIndex === loopIndex
			) {
				indexes.push(j);
				j++;
			}
			rows.push({
				kind: "group",
				key: `${loopNodeId}:${loopIndex}`,
				label: entry.loopItemLabel || `Item ${loopIndex + 1}`,
				worst: worstResult(indexes.map((idx) => entries[idx].result)),
				indexes,
			});
			i = j;
		} else {
			rows.push({ kind: "entry", index: i });
			i++;
		}
	}
	return rows;
}

/** The backend caps snapshots at ~4KB, replacing oversized payloads with a
 * { _truncated, preview } marker whose `preview` is a raw JSON prefix. */
function isTruncated(v: unknown): v is { _truncated: true; preview?: string } {
	return (
		typeof v === "object" &&
		v !== null &&
		(v as { _truncated?: unknown })._truncated === true
	);
}

/** input/output are `v.any()` — stringify defensively, never throw on render. */
function JsonBlock({ label, value }: { label: string; value: unknown }) {
	const truncated = isTruncated(value);
	let text: string;
	if (truncated) {
		text = String(value.preview ?? "");
	} else {
		try {
			text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
		} catch {
			text = String(value);
		}
	}
	return (
		<div className="space-y-1">
			<div className="flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
				<span>{label}</span>
				{truncated && (
					<span className="rounded bg-warning-soft px-1 py-px text-2xs font-medium normal-case tracking-normal text-warning-foreground">
						truncated
					</span>
				)}
			</div>
			<pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/60 p-2 font-mono text-xs leading-relaxed text-foreground">
				{text}
				{truncated && "…"}
			</pre>
		</div>
	);
}

/** A request to open one step's entry; a new object re-applies the same step. */
export type DebugFocus = { nodeId: string };

/** The step's first failure, else its first entry. */
function focusIndex(entries: ExecutedNode[], nodeId: string): number {
	const failed = entries.findIndex(
		(e) => e.nodeId === nodeId && e.result === "failed",
	);
	return failed >= 0 ? failed : entries.findIndex((e) => e.nodeId === nodeId);
}

interface DebugTimelineProps {
	entries: ExecutedNode[];
	rfNodes: Node[];
	onNavigateToNode: (nodeId: string) => void;
	focus?: DebugFocus | null;
}

export function DebugTimeline({
	entries,
	rfNodes,
	onNavigateToNode,
	focus,
}: DebugTimelineProps) {
	// One entry's detail pane open at a time keeps the 280px panel legible.
	const [expanded, setExpanded] = useState<number | null>(null);
	// Group open/closed overrides, keyed by "loopNodeId:loopIndex". A key
	// absent here falls back to the failed-wins default, so a group that
	// picks up a failure as a streaming test run continues auto-opens.
	const [groupOverrides, setGroupOverrides] = useState<Record<string, boolean>>(
		{},
	);

	const rows = useMemo(() => groupEntries(entries), [entries]);
	const listRef = useRef<HTMLOListElement>(null);

	const [appliedFocus, setAppliedFocus] = useState<DebugFocus | null>(null);
	// A fresh object per request so the effect below re-runs for a repeat click.
	const [focusTarget, setFocusTarget] = useState<{ index: number } | null>(
		null,
	);
	if (focus && focus !== appliedFocus) {
		setAppliedFocus(focus);
		const index = focusIndex(entries, focus.nodeId);
		const entry = entries[index];
		if (entry) {
			setExpanded(index);
			setFocusTarget({ index });
			if (entry.loopNodeId != null && entry.loopIndex != null) {
				const key = `${entry.loopNodeId}:${entry.loopIndex}`;
				setGroupOverrides((prev) => ({ ...prev, [key]: true }));
			}
		}
	}

	useEffect(() => {
		if (!focusTarget) return;
		const toggle = listRef.current?.querySelector<HTMLElement>(
			`[data-entry-index="${focusTarget.index}"] button`,
		);
		toggle?.focus({ preventScroll: true });
		toggle?.scrollIntoView({ block: "nearest" });
	}, [focusTarget]);

	if (entries.length === 0) return null;

	const renderEntry = (i: number) => {
		const entry = entries[i];
		const isOpen = expanded === i;
		const label = resolveLabel(entry.nodeId, rfNodes);
		const duration =
			entry.completedAt != null && entry.startedAt != null
				? formatDuration(entry.completedAt - entry.startedAt)
				: null;
		const hasDetail =
			entry.input !== undefined ||
			entry.output !== undefined ||
			entry.error != null ||
			entry.recordsProcessed != null;

		return (
			<li key={i} data-entry-index={i}>
				<div className={cn("rounded-md", isOpen && "bg-accent/40")}>
					<div className="flex items-center gap-1">
						<button
							type="button"
							aria-expanded={isOpen}
							onClick={() => setExpanded(isOpen ? null : i)}
							className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
						>
							<ChevronRight
								className={cn(
									"size-3 shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-150",
									isOpen && "rotate-90",
								)}
							/>
							<span className="shrink-0">
								{RESULT_ICON[entry.result] ?? RESULT_ICON.skipped}
							</span>
							<span className="min-w-0 flex-1 truncate text-sm">
								<span className="tabular-nums text-muted-foreground">
									{i + 1}.
								</span>{" "}
								{label}
							</span>
							{entry.truncated && (
								<Tooltip>
									<TooltipTrigger
										render={
											<Badge
												variant="warning"
												className="shrink-0 gap-1 px-1.5 py-0 text-2xs"
											/>
										}
									>
										<AlertTriangle className="size-2.5" aria-hidden />
										Truncated
									</TooltipTrigger>
									<TooltipContent side="top" className="max-w-xs">
										This step stopped scanning at the{" "}
										{FETCH_SCAN_CEILING.toLocaleString()} most recent records;
										older records were not considered.
									</TooltipContent>
								</Tooltip>
							)}
							{duration && (
								<span className="shrink-0 text-xs tabular-nums text-muted-foreground">
									{duration}
								</span>
							)}
						</button>
						<Button
							variant="ghost"
							size="icon-sm"
							onClick={() => onNavigateToNode(entry.nodeId)}
							aria-label={`Focus ${label} on canvas`}
							className="shrink-0 text-muted-foreground"
						>
							<Crosshair className="size-3.5" />
						</Button>
					</div>

					{isOpen && (
						<div className="space-y-2 pb-2 pl-7 pr-2">
							{entry.error != null && (
								<div className="rounded-md bg-danger-soft px-2 py-1.5 text-xs text-danger-foreground">
									{entry.error}
								</div>
							)}
							{entry.recordsProcessed != null && (
								<div className="text-xs text-muted-foreground">
									{entry.recordsProcessed} record
									{entry.recordsProcessed === 1 ? "" : "s"} processed
								</div>
							)}
							{entry.input !== undefined && (
								<JsonBlock label="Input" value={entry.input} />
							)}
							{entry.output !== undefined && (
								<JsonBlock label="Output" value={entry.output} />
							)}
							{!hasDetail && (
								<div className="text-xs text-muted-foreground">
									No data captured for this step.
								</div>
							)}
						</div>
					)}
				</div>
			</li>
		);
	};

	return (
		<ol ref={listRef} className="space-y-0.5">
			{rows.map((row) => {
				if (row.kind === "entry") return renderEntry(row.index);

				const isGroupOpen = groupOverrides[row.key] ?? row.worst === "failed";
				return (
					<li key={row.key}>
						<button
							type="button"
							aria-expanded={isGroupOpen}
							onClick={() =>
								setGroupOverrides((prev) => ({
									...prev,
									[row.key]: !isGroupOpen,
								}))
							}
							className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
						>
							<ChevronRight
								className={cn(
									"size-3 shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-150",
									isGroupOpen && "rotate-90",
								)}
							/>
							<span className="shrink-0">
								{RESULT_ICON[row.worst] ?? RESULT_ICON.skipped}
							</span>
							<span className="min-w-0 flex-1 truncate text-sm font-medium">
								{row.label}
							</span>
							<span className="shrink-0 text-xs tabular-nums text-muted-foreground">
								{row.indexes.length} step{row.indexes.length === 1 ? "" : "s"}
							</span>
						</button>
						{isGroupOpen && (
							<ol className="ml-3.5 space-y-0.5 border-l border-border/60 pl-2">
								{row.indexes.map((i) => renderEntry(i))}
							</ol>
						)}
					</li>
				);
			})}
		</ol>
	);
}
