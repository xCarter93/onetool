"use client";

import { ArrowLeft, Download, Flag, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { CsvSchemaGuideDrawer } from "@/app/(workspace)/clients/components/csv-schema-guide";
import { Badge } from "@/components/reui/badge";
import {
	Frame,
	FrameDescription,
	FrameFooter,
	FrameHeader,
	FramePanel,
} from "@/components/reui/frame";
import { Button } from "@/components/ui/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { CLIENT_SCHEMA_FIELDS } from "@/types/csv-import";
import { useImportWizard } from "../hooks/use-import-wizard";
import { downloadTemplateCsv } from "../utils/template-csv";
import { ImportStepNav } from "./import-step-nav";
import { StepMapColumns } from "./step-map-columns";
import { type ReviewActionState, StepReviewValues } from "./step-review-values";
import { StepUpload } from "./step-upload";

interface ImportWizardProps {
	embedded?: boolean;
	onComplete?: (result: { successCount: number }) => void;
}

export function ImportWizard({
	embedded = false,
	onComplete,
}: ImportWizardProps = {}) {
	const router = useRouter();
	const [reviewAction, setReviewAction] = useState<ReviewActionState | null>(
		null,
	);
	const {
		state,
		currentStep,
		selectedMappingColumn,
		setSelectedMappingColumn,
		manualOverrides,
		analysisError,
		navigateTo,
		goNext,
		goBack,
		startOver,
		handleFileSelect,
		handleMappingChange,
		handleRetryAnalysis,
		handleClearFile,
		handleProceedUnmapped,
		handleImportData,
		setRowSkip,
		initReviewSkippedRows,
	} = useImportWizard({
		embedded,
		source: embedded ? "onboarding" : "clients_page",
	});

	// --- Step guard: redirect to upload if state is missing (standalone only) ---
	useEffect(() => {
		if (!embedded && currentStep !== "upload" && !state.analysisResult) {
			router.replace("/clients/import?step=upload");
		}
	}, [embedded, currentStep, state.analysisResult, router]);

	// --- Notify host page when import completes in embedded mode ---
	useEffect(() => {
		if (embedded && state.importResult && onComplete) {
			onComplete({ successCount: state.importResult.successCount });
		}
	}, [embedded, state.importResult, onComplete]);

	// --- Compute unmapped required fields for inline validation ---
	const unmappedRequiredFields = useMemo(() => {
		const requiredFields = Object.entries(CLIENT_SCHEMA_FIELDS)
			.filter(([, info]) => info.required)
			.map(([name]) => name);
		const activeMappings = (state.mappings || []).filter(
			(m) => m.schemaField !== "__skip__",
		);
		const mappedFields = new Set(activeMappings.map((m) => m.schemaField));
		return new Set(requiredFields.filter((f) => !mappedFields.has(f)));
	}, [state.mappings]);

	// --- Compute "Continue" enabled state ---
	const canContinue = useMemo(() => {
		switch (currentStep) {
			case "upload":
				return !!state.analysisResult && !state.isAnalyzing;
			case "map": {
				const activeMappings = (state.mappings || []).filter(
					(m) => m.schemaField !== "__skip__",
				);
				const mappedFields = new Set(activeMappings.map((m) => m.schemaField));
				const allRequiredMapped = unmappedRequiredFields.size === 0;
				// Check no duplicate mappings
				const noDuplicates = mappedFields.size === activeMappings.length;
				return allRequiredMapped && noDuplicates;
			}
			default:
				return false;
		}
	}, [currentStep, state, unmappedRequiredFields]);

	// --- Secondary footer buttons (Start over / Back), grouped left of the primary ---
	const secondaryButtons = useMemo(() => {
		const buttons: Array<{
			label: string;
			onClick: () => void;
			variant: "outline" | "ghost";
			disabled?: boolean;
			icon?: ReactNode;
		}> = [];

		if (currentStep !== "upload" || state.analysisResult) {
			buttons.push({
				label: "Start over",
				onClick: startOver,
				variant: "ghost",
				disabled: state.isImporting,
			});
		}

		if (currentStep !== "upload") {
			buttons.push({
				label: "Back",
				onClick: goBack,
				variant: "outline",
				disabled: state.isImporting,
				icon: <ArrowLeft className="size-4" />,
			});
		}

		return buttons;
	}, [currentStep, state.analysisResult, state.isImporting, startOver, goBack]);

	// --- Contextual footer hint (left side, like the ReUI block) ---
	const footerHint = useMemo(() => {
		switch (currentStep) {
			case "upload":
				return "Upload a CSV file to get started.";
			case "map":
				return "Match your columns, then continue.";
			case "review":
				if (reviewAction?.isResultsMode) return "Import complete.";
				if (reviewAction?.isImporting) return "Importing your clients…";
				return "Review your rows and fix any errors before importing.";
			default:
				return "";
		}
	}, [currentStep, reviewAction]);

	// --- Render step content ---
	const renderStep = () => {
		switch (currentStep) {
			case "upload":
				return (
					<StepUpload
						isAnalyzing={state.isAnalyzing}
						analysisResult={state.analysisResult}
						onFileSelect={handleFileSelect}
						analysisError={analysisError}
						onRetryAnalysis={handleRetryAnalysis}
						onClearFile={handleClearFile}
						onProceedUnmapped={handleProceedUnmapped}
					/>
				);
			case "map":
				if (!state.analysisResult) return null;
				return (
					<StepMapColumns
						mappings={state.mappings || []}
						analysisResult={state.analysisResult}
						selectedColumn={selectedMappingColumn}
						onMappingChange={handleMappingChange}
						onSelectColumn={setSelectedMappingColumn}
						manualOverrides={manualOverrides}
						unmappedRequiredFields={unmappedRequiredFields}
					/>
				);
			case "review":
				if (!state.fileContent) return null;
				return (
					<StepReviewValues
						fileContent={state.fileContent}
						mappings={state.mappings || []}
						reviewSkippedRows={state.reviewSkippedRows ?? new Set()}
						setRowSkip={setRowSkip}
						initReviewSkippedRows={initReviewSkippedRows}
						isImporting={state.isImporting ?? false}
						importResult={state.importResult ?? null}
						importProgress={state.importProgress}
						onImport={handleImportData}
						onActionStateChange={setReviewAction}
					/>
				);
			default:
				return null;
		}
	};

	// --- Right-side footer action ---
	const renderRightAction = () => {
		// Steps 1-2: a simple Continue button.
		if (currentStep !== "review") {
			return (
				<Button onClick={goNext} disabled={!canContinue}>
					Continue
				</Button>
			);
		}

		// Review step: import / results button (state lifted from StepReviewValues).
		if (!reviewAction) {
			return <Button disabled>Import clients</Button>;
		}
		if (reviewAction.isResultsMode) {
			// Embedded onboarding swaps the wizard out via onComplete — no button needed.
			if (embedded) return null;
			return (
				<Button onClick={() => router.push("/clients")}>Go to Clients</Button>
			);
		}
		if (reviewAction.isImporting) {
			return (
				<Button disabled>
					<Loader2 className="size-4 animate-spin" />
					Importing...
				</Button>
			);
		}

		const count = reviewAction.importableCount;
		const label = `Import ${count} client${count !== 1 ? "s" : ""}`;
		if (reviewAction.hasValidationErrors) {
			return (
				<Tooltip>
					<TooltipTrigger render={<span className="inline-flex" />}>
						<Button disabled>{label}</Button>
					</TooltipTrigger>
					<TooltipContent>
						{reviewAction.validationErrorCount} validation error
						{reviewAction.validationErrorCount !== 1 ? "s" : ""} found. Fix
						errors before importing.
					</TooltipContent>
				</Tooltip>
			);
		}
		if (reviewAction.overBudgetBy > 0) {
			return (
				<Tooltip>
					<TooltipTrigger render={<span className="inline-flex" />}>
						<Button disabled>{label}</Button>
					</TooltipTrigger>
					<TooltipContent>
						This import exceeds your plan&apos;s remaining rows by{" "}
						{reviewAction.overBudgetBy.toLocaleString()}. Skip rows or upgrade
						to import.
					</TooltipContent>
				</Tooltip>
			);
		}
		return (
			<Button onClick={reviewAction.triggerImport} disabled={count === 0}>
				{label}
			</Button>
		);
	};

	const rightAction = renderRightAction();

	// Header description: the file once uploaded, otherwise a short hint.
	const headerDescription =
		state.file?.name ?? "Bulk-import your clients from a CSV file";
	// Step number for tab/panel ARIA wiring (matches the stepper trigger ids).
	const activeStepNumber = { upload: 1, map: 2, review: 3 }[currentStep];

	const wizard = (
		<Frame
			variant="ghost"
			className={cn("w-full gap-0 bg-transparent p-0", !embedded && "h-full")}
		>
			{/* Header sits on the frame (chrome), like the /automations pattern */}
			<FrameHeader className="workspace-page-header shrink-0 flex-row items-start justify-between gap-3 px-0">
				<div className="flex min-w-0 flex-col gap-px">
					<h1 className="text-2xl font-semibold text-foreground">
						Import clients
					</h1>
					<FrameDescription className="truncate text-xs">
						{headerDescription}
					</FrameDescription>
				</div>
				<div className="flex shrink-0 items-center gap-2">
					{currentStep === "upload" && (
						<>
							<Button
								variant="ghost"
								size="sm"
								onClick={() => void downloadTemplateCsv()}
							>
								<Download className="size-4" />
								Template
							</Button>
							<CsvSchemaGuideDrawer entityType="clients" />
						</>
					)}
					<Badge variant="primary-light" size="lg" radius="full">
						Clients
					</Badge>
				</div>
			</FrameHeader>

			{/* White content panel: step timeline (fixed) + scrollable step body */}
			<FramePanel
				className={cn(
					"flex flex-col rounded-none border-0 bg-transparent p-0 shadow-none before:hidden",
					!embedded && "min-h-0",
				)}
			>
				<div className="shrink-0 border-b px-0 py-5">
					<ImportStepNav
						currentStep={currentStep}
						onStepClick={navigateTo}
						disabled={state.isImporting}
					/>
				</div>
				<div
					id={`stepper-panel-${activeStepNumber}`}
					role="tabpanel"
					aria-labelledby={`stepper-tab-${activeStepNumber}`}
					className={cn("py-6", !embedded && "flex-1 min-h-0 overflow-y-auto")}
				>
					{renderStep()}
				</div>
			</FramePanel>

			{/* Footer sits on the frame: hint on the left, actions on the right */}
			<FrameFooter className="shrink-0 flex-row items-center justify-between gap-3 border-t px-0 py-4">
				<div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
					<Flag className="size-4 shrink-0" />
					<span className="truncate">{footerHint}</span>
				</div>
				<div className="flex shrink-0 items-center gap-2">
					{secondaryButtons.map((button) => (
						<Button
							key={button.label}
							variant={button.variant}
							onClick={button.onClick}
							disabled={button.disabled}
						>
							{button.icon}
							{button.label}
						</Button>
					))}
					{rightAction}
				</div>
			</FrameFooter>
		</Frame>
	);

	if (embedded) {
		return wizard;
	}

	return (
		<div className="workspace-page h-[calc(100dvh-7rem)]">
			<div className="h-full w-full">{wizard}</div>
		</div>
	);
}
