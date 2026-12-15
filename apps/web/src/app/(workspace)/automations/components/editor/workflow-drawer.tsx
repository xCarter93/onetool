"use client";

import type { Doc } from "@onetool/backend/convex/_generated/dataModel";
import type { Node } from "@xyflow/react";
import {
	AlertTriangle,
	FlaskConical,
	PanelLeft,
	PanelLeftClose,
	Plus,
} from "lucide-react";
import { useMemo, useState } from "react";
import {
	PillTabs,
	PillTabsContent,
	PillTabsList,
	PillTabsTrigger,
} from "@/components/shared/pill-tabs";
import { Button } from "@/components/ui/button";
import Modal from "@/components/ui/modal";
import type { RunRecordRef } from "../../hooks/use-automation-editor";
import type { EditorNode } from "../../lib/flow-adapter";
import {
	type FormulaResource,
	MAX_FORMULAS,
	type TriggerConfig,
	triggerScopeObjectType,
	type WorkflowNode,
	type WorkflowNodeType,
} from "../../lib/node-types";
import { DebugPanel } from "./debug-panel";
import type { DebugFocus } from "./debug-timeline";
import { FormulaEditorModal, type SampleRecord } from "./formula-editor-modal";

export type DrawerTab = "resources" | "debug";

interface WorkflowDrawerProps {
	trigger: TriggerConfig | null | undefined;
	nodes: EditorNode[];
	rfNodes: Node[];
	onNavigateToNode: (nodeId: string) => void;
	open: boolean;
	onToggle: () => void;
	tab: DrawerTab;
	onTabChange: (tab: DrawerTab) => void;
	/** Step whose Debug timeline entry should open. */
	debugFocus: DebugFocus | null;
	formulas: FormulaResource[];
	onFormulasChange: (next: FormulaResource[]) => void;
	/** Save-blocking problems keyed by formula id, from validateWorkflowForSave. */
	formulaWarnings?: Map<string, string>;
	sampleRecords: SampleRecord[];
	// Debug tab — dry-run lifecycle (owns what the top bar used to).
	execution: Doc<"workflowExecutions"> | null | undefined;
	isRunning: boolean;
	isStartingTest: boolean;
	hasActiveRun: boolean;
	onStartTest: (record?: RunRecordRef) => void;
	onCancelTest: () => void;
}

const RETURN_TYPE_BADGE_LABELS: Record<FormulaResource["returnType"], string> =
	{
		number: "NUM",
		currency: "$",
		text: "TXT",
		date: "DATE",
		boolean: "BOOL",
	};

/**
 * Text fields interpolate {{path}}; formula expressions parse {path} — see
 * packages/backend/convex/lib/formula/tokenizer.ts. Exported for testing.
 */
export function formatVariableToken(
	path: string,
	format: "text" | "formula",
): string {
	return format === "formula" ? `{${path}}` : `{{${path}}}`;
}

const NODE_TYPE_LABELS: Record<WorkflowNodeType, string> = {
	condition: "Condition",
	action: "Update record",
	fetch_records: "Fetch records",
	loop: "Loop",
	aggregate: "Aggregate",
	adjust_time: "Adjust time",
	delay: "Delay",
	delay_until: "Delay until",
	end: "End",
	next_item: "Next item",
};

/** Nodes and other formulas that reference a formula id. */
type FormulaReferences = { nodes: WorkflowNode[]; formulas: FormulaResource[] };

/**
 * Everything referencing `formula.<id>`. Node configs store the path verbatim
 * in `var` value-refs and interpolate `{{formula.<id>}}` inside message
 * strings, so a serialized-config substring scan catches both; formula ids are
 * fixed-length and unique, so there are no false prefix matches.
 */
function findFormulaReferences(
	id: string,
	nodes: WorkflowNode[],
	formulas: FormulaResource[],
): FormulaReferences {
	const token = `formula.${id}`;
	return {
		nodes: nodes.filter(
			(n) => n.config != null && JSON.stringify(n.config).includes(token),
		),
		formulas: formulas.filter(
			(f) => f.id !== id && f.expression.includes(token),
		),
	};
}

export function WorkflowDrawer({
	trigger,
	nodes,
	rfNodes,
	onNavigateToNode,
	open,
	onToggle,
	tab,
	onTabChange,
	debugFocus,
	formulas,
	onFormulasChange,
	formulaWarnings,
	sampleRecords,
	execution,
	isRunning,
	isStartingTest,
	hasActiveRun,
	onStartTest,
	onCancelTest,
}: WorkflowDrawerProps) {
	// Which variable + syntax was last copied — drives the row's check-mark.
	// null = closed; { formula: null } = create; { formula: F } = edit F.
	const [formulaModal, setFormulaModal] = useState<{
		formula: FormulaResource | null;
	} | null>(null);
	// Pending formula deletion, awaiting confirmation.
	const [deleteTarget, setDeleteTarget] = useState<{
		formula: FormulaResource;
		references: FormulaReferences;
	} | null>(null);

	const workflowNodes = useMemo(
		() => nodes.filter((n): n is WorkflowNode => n.type !== "placeholder"),
		[nodes],
	);

	const handleSaveFormula = (next: FormulaResource) => {
		const exists = formulas.some((f) => f.id === next.id);
		onFormulasChange(
			exists
				? formulas.map((f) => (f.id === next.id ? next : f))
				: [...formulas, next],
		);
	};

	const handleDeleteFormula = (id: string) => {
		onFormulasChange(formulas.filter((f) => f.id !== id));
	};

	// Gate deletion behind a confirm + reference scan. Both the drawer and the
	// editor modal's Delete route through requestDeleteFormula (onDelete), so
	// neither reaches handleDeleteFormula without confirmation.
	const requestDeleteFormula = (id: string) => {
		const formula = formulas.find((f) => f.id === id);
		if (!formula) return;
		setDeleteTarget({
			formula,
			references: findFormulaReferences(id, workflowNodes, formulas),
		});
	};

	const confirmDeleteFormula = () => {
		if (!deleteTarget) return;
		const deletedId = deleteTarget.formula.id;
		handleDeleteFormula(deletedId);
		// Close the editor if it's still open on the just-deleted formula, else
		// its Save would re-append (restore) it.
		setFormulaModal((current) =>
			current?.formula?.id === deletedId ? null : current,
		);
		setDeleteTarget(null);
	};

	const formulaModalElement = (
		<FormulaEditorModal
			open={formulaModal !== null}
			onOpenChange={(next) => {
				if (!next) setFormulaModal(null);
			}}
			formula={formulaModal?.formula ?? null}
			formulas={formulas}
			nodes={workflowNodes}
			trigger={trigger ?? null}
			sampleRecords={sampleRecords}
			onSave={handleSaveFormula}
			onDelete={requestDeleteFormula}
		/>
	);

	const hasReferences =
		deleteTarget !== null &&
		(deleteTarget.references.nodes.length > 0 ||
			deleteTarget.references.formulas.length > 0);

	const deleteConfirmElement = deleteTarget && (
		<Modal
			isOpen
			onClose={() => setDeleteTarget(null)}
			title="Delete formula"
			size="sm"
		>
			<div className="space-y-4">
				<div className="flex items-start gap-3">
					<div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-red-50 text-red-500 dark:bg-red-950/40 dark:text-red-400">
						<AlertTriangle className="h-5 w-5" />
					</div>
					<div className="space-y-1">
						<p className="text-sm font-medium text-foreground">
							Delete{" "}
							<span className="font-semibold">{deleteTarget.formula.name}</span>
							?
						</p>
						<p className="text-sm text-muted-foreground">
							This cannot be undone once you save the workflow.
						</p>
					</div>
				</div>

				{hasReferences && (
					<div className="rounded-md border border-amber-200 bg-amber-50 p-3 dark:border-amber-900/50 dark:bg-amber-950/30">
						<p className="text-xs font-medium text-amber-800 dark:text-amber-300">
							These reference it and will resolve to empty:
						</p>
						<ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-xs text-amber-700 dark:text-amber-400">
							{deleteTarget.references.nodes.map((n) => (
								<li key={n.id}>{NODE_TYPE_LABELS[n.type]} step</li>
							))}
							{deleteTarget.references.formulas.map((f) => (
								<li key={f.id}>Formula — {f.name}</li>
							))}
						</ul>
					</div>
				)}

				<div className="flex justify-end gap-2">
					<Button
						variant="outline"
						size="sm"
						onClick={() => setDeleteTarget(null)}
					>
						Cancel
					</Button>
					<Button
						variant="destructive"
						size="sm"
						onClick={confirmDeleteFormula}
					>
						Delete formula
					</Button>
				</div>
			</div>
		</Modal>
	);

	if (!open) {
		return (
			<div className="absolute left-3 top-3 z-10 flex w-10 flex-col items-center rounded-lg border border-border bg-card py-1.5 shadow-floating">
				<Button
					variant="ghost"
					size="icon-sm"
					onClick={onToggle}
					aria-label="Open workflow panel"
				>
					<PanelLeft className="h-4 w-4" />
				</Button>
				{formulaModalElement}
				{deleteConfirmElement}
			</div>
		);
	}

	return (
		<div className="absolute bottom-3 left-3 top-3 z-10 flex w-[320px] flex-col overflow-hidden rounded-lg border border-border bg-card shadow-floating">
			<div className="flex h-11 shrink-0 items-center justify-between border-b border-border pl-4 pr-2">
				<span className="text-base font-semibold">Workflow</span>
				<Button
					variant="ghost"
					size="icon-sm"
					onClick={onToggle}
					aria-label="Collapse workflow panel"
				>
					<PanelLeftClose className="h-4 w-4" />
				</Button>
			</div>

			<PillTabs
				value={tab}
				onValueChange={(value) => onTabChange(value as DrawerTab)}
				className="flex min-h-0 flex-1 flex-col gap-0"
			>
				<div className="border-b border-border px-3 py-2">
					<PillTabsList className="overflow-x-auto">
						<PillTabsTrigger value="resources">Formulas</PillTabsTrigger>
						<PillTabsTrigger value="debug">
							<FlaskConical className="size-3.5" />
							Debug
						</PillTabsTrigger>
					</PillTabsList>
				</div>

				<PillTabsContent
					value="resources"
					className="mt-0 min-h-0 flex-1 overflow-y-auto"
				>
					<div className="p-3">
						<div className="mb-2 flex items-center justify-between">
							<span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
								Formulas
							</span>
							<Button
								variant="ghost"
								size="xs"
								onClick={() => setFormulaModal({ formula: null })}
								disabled={formulas.length >= MAX_FORMULAS}
								className="text-muted-foreground"
							>
								<Plus className="h-3 w-3" />
								New formula
							</Button>
						</div>
						{formulas.length === 0 ? (
							<p className="text-sm text-muted-foreground">
								No formulas yet — reusable expressions you can reference
								anywhere.
							</p>
						) : (
							<div className="space-y-0.5">
								{formulas.map((f) => (
									<button
										key={f.id}
										type="button"
										onClick={() => setFormulaModal({ formula: f })}
										title={formulaWarnings?.get(f.id) ?? `Edit "${f.name}"`}
										className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
									>
										<span className="flex-1 truncate text-sm">{f.name}</span>
										{formulaWarnings?.has(f.id) && (
											<AlertTriangle
												className="size-3.5 shrink-0 text-warning-foreground"
												aria-label={formulaWarnings.get(f.id)}
											/>
										)}
										<span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-2xs uppercase tracking-wide text-muted-foreground">
											{RETURN_TYPE_BADGE_LABELS[f.returnType]}
										</span>
									</button>
								))}
							</div>
						)}
					</div>
				</PillTabsContent>

				<PillTabsContent
					value="debug"
					className="mt-0 min-h-0 flex-1 overflow-y-auto"
				>
					<DebugPanel
						objectType={triggerScopeObjectType(trigger) ?? undefined}
						triggerType={trigger?.type}
						sampleRecords={sampleRecords}
						execution={execution}
						isRunning={isRunning}
						isStartingTest={isStartingTest}
						hasActiveRun={hasActiveRun}
						onStartTest={onStartTest}
						onCancel={onCancelTest}
						rfNodes={rfNodes}
						onNavigateToNode={onNavigateToNode}
						focus={debugFocus}
					/>
				</PillTabsContent>
			</PillTabs>

			{formulaModalElement}
			{deleteConfirmElement}
		</div>
	);
}
