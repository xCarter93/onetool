"use client";

import {
	Copy,
	EllipsisVertical,
	type LucideIcon,
	Trash2,
	TriangleAlert,
} from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { BaseNode, BaseNodeHeaderTitle } from "@/components/base-node";
import { Button } from "@/components/ui/button";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { NOT_DUPLICABLE_REASON } from "../../lib/duplicable";
import {
	type NodeRunResult,
	type NodeRunStatus,
	nodeResultFacts,
	RUN_STATUS_META,
} from "../../lib/run-status";
import { STEP_FAMILY_STYLE, type StepFamily } from "../../lib/step-family";
import { useNodeActions } from "./node-actions-context";
import { useCanvasRun } from "./run-status-context";

interface FlowNodeCardProps {
	nodeId: string;
	family: StepFamily;
	icon: LucideIcon;
	title: string;
	/** Sentence summary; use SummarySlot for each configurable value. */
	children: ReactNode;
	/** First save-blocking problem for this node, from lib/validation. */
	warning?: string;
	/** Branching steps can't be cloned in place; the menu says why. */
	duplicable?: boolean;
	/** Trigger and flow markers have no step menu. */
	menu?: boolean;
	handles?: ReactNode;
	ariaLabel: string;
	className?: string;
}

// The slot stays reserved for the whole run so the header never shifts as steps
// change state; the glyph inherits the band color and the wrapper ring carries tone.
function RunStatusIcon({ status }: { status: NodeRunStatus | undefined }) {
	if (!status || status === "idle")
		return <span className="size-4 shrink-0" aria-hidden />;
	const { icon: Icon, label } = RUN_STATUS_META[status];
	return (
		<span className="flex size-4 shrink-0 items-center justify-center">
			{Icon ? (
				<Icon className="size-4" aria-hidden />
			) : (
				<Spinner
					className="size-4 motion-reduce:animate-none"
					role="presentation"
					aria-hidden
					aria-label={undefined}
				/>
			)}
			<span className="sr-only">{label}</span>
		</span>
	);
}

const FOOTER =
	"flex items-center gap-1.5 border-t border-border px-3 py-1.5 text-xs";

function RunResultLine({ result }: { result: NodeRunResult }) {
	if (result.status === "failed") {
		const error = result.error ?? "This step failed";
		return (
			<div className={cn(FOOTER, "text-destructive")} title={error}>
				<span className="truncate">{error}</span>
			</div>
		);
	}
	if (result.status !== "success") return null;
	const facts = nodeResultFacts(result);
	if (facts.length === 0) return null;
	return (
		<div className={cn(FOOTER, "tabular-nums text-muted-foreground")}>
			{facts.map((fact, i) => (
				<Fragment key={fact}>
					{i > 0 && (
						<span
							aria-hidden
							className="size-1 shrink-0 rounded-full bg-muted-foreground/40"
						/>
					)}
					<span className="truncate">{fact}</span>
				</Fragment>
			))}
		</div>
	);
}

export function FlowNodeCard({
	nodeId,
	family,
	icon: Icon,
	title,
	children,
	warning,
	duplicable = true,
	menu = true,
	handles,
	ariaLabel,
	className,
}: FlowNodeCardProps) {
	const { band } = STEP_FAMILY_STYLE[family];
	const actions = useNodeActions();
	const showMenu = menu && (actions.onDuplicate || actions.onDelete);
	const run = useCanvasRun();
	const runStatus = run?.statuses[nodeId];
	// Held until the run finishes: footers growing mid-stream would reflow the graph.
	const runResult = run && !run.live ? run.results[nodeId] : undefined;
	const runLabel =
		runStatus && runStatus !== "idle" ? RUN_STATUS_META[runStatus].label : null;

	const card = (
		<BaseNode
			className={cn("w-[300px]", className)}
			aria-label={runLabel ? `${ariaLabel}, ${runLabel}` : ariaLabel}
		>
			{handles}
			<header
				className={cn(
					"flex h-9 items-center gap-2 rounded-t-[inherit] px-3",
					band,
				)}
			>
				<Icon className="h-4 w-4 shrink-0" aria-hidden />
				<BaseNodeHeaderTitle className="truncate text-sm">
					{title}
				</BaseNodeHeaderTitle>
				{run && <RunStatusIcon status={runStatus} />}
				{showMenu && (
					<DropdownMenu>
						<DropdownMenuTrigger
							render={
								<Button
									variant="ghost"
									size="icon-xs"
									className="nodrag nopan -mr-1.5 shrink-0 text-inherit hover:bg-primary-foreground/15 hover:text-inherit"
									aria-label={`${title} step menu`}
									onClick={(e) => e.stopPropagation()}
								/>
							}
						>
							<EllipsisVertical className="h-4 w-4" />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="w-44">
							<DropdownMenuItem
								disabled={!duplicable || !actions.onDuplicate}
								onClick={() => actions.onDuplicate?.(nodeId)}
							>
								<Copy />
								{duplicable ? "Duplicate" : NOT_DUPLICABLE_REASON}
							</DropdownMenuItem>
							<DropdownMenuItem
								variant="destructive"
								disabled={!actions.onDelete}
								onClick={() => actions.onDelete?.(nodeId)}
							>
								<Trash2 />
								Delete
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				)}
			</header>
			<p className="px-3 py-2.5 text-sm leading-5 text-muted-foreground">
				{children}
			</p>
			{!warning && runResult && <RunResultLine result={runResult} />}
			{warning && (
				<>
					<div
						role="status"
						className="flex items-start gap-1.5 border-t border-border px-3 py-1.5 text-xs text-warning-foreground"
					>
						<TriangleAlert
							className="mt-0.5 h-3.5 w-3.5 shrink-0"
							aria-hidden
						/>
						<span>{warning}</span>
					</div>
					<span
						aria-hidden
						className="absolute -top-2 -right-2 flex h-4 w-4 items-center justify-center rounded-full border-2 border-warning bg-card"
					>
						<TriangleAlert className="h-2.5 w-2.5 text-warning-foreground" />
					</span>
				</>
			)}
		</BaseNode>
	);

	if (!showMenu) return card;

	return (
		<ContextMenu>
			<ContextMenuTrigger className="block">{card}</ContextMenuTrigger>
			<ContextMenuContent className="w-44">
				<ContextMenuItem
					disabled={!duplicable || !actions.onDuplicate}
					onClick={() => actions.onDuplicate?.(nodeId)}
				>
					<Copy />
					{duplicable ? "Duplicate" : NOT_DUPLICABLE_REASON}
				</ContextMenuItem>
				<ContextMenuItem
					variant="destructive"
					disabled={!actions.onDelete}
					onClick={() => actions.onDelete?.(nodeId)}
				>
					<Trash2 />
					Delete
				</ContextMenuItem>
			</ContextMenuContent>
		</ContextMenu>
	);
}
