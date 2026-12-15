"use client";

import { AlertTriangle, Eye } from "lucide-react";
import { Badge } from "@/components/reui/badge";
import type { CsvAnalysisResult, FieldMapping } from "@/types/csv-import";
import { CLIENT_SCHEMA_FIELDS } from "@/types/csv-import";
import { detectTypeMismatches } from "../utils/mapping-utils";

interface DataPreviewPanelProps {
	selectedColumn: string | null;
	mappings: FieldMapping[];
	analysisResult: CsvAnalysisResult;
}

function MappingSummaryStats({ mappings }: { mappings: FieldMapping[] }) {
	const total = mappings.length;
	const activeMappings = mappings.filter((m) => m.schemaField !== "__skip__");
	const mapped = activeMappings.length;

	const requiredFields = Object.entries(CLIENT_SCHEMA_FIELDS)
		.filter(([, info]) => info.required)
		.map(([name]) => name);

	const mappedFieldSet = new Set(activeMappings.map((m) => m.schemaField));

	return (
		<div className="space-y-4 p-4">
			<div className="flex items-center gap-2">
				<div className="rounded-full bg-muted p-2">
					<Eye className="w-5 h-5 text-muted-foreground" />
				</div>
				<div>
					<p className="text-sm font-medium text-foreground">
						Mapping overview
					</p>
					<p className="text-xs text-muted-foreground">
						{mapped} of {total} columns mapped
					</p>
				</div>
			</div>

			<div className="border-t border-border pt-3 space-y-2">
				<h4 className="text-xs font-semibold text-foreground uppercase tracking-wider">
					Required fields
				</h4>
				{requiredFields.map((field) => {
					const isMapped = mappedFieldSet.has(field);
					return (
						<div
							key={field}
							className="flex items-center justify-between text-xs"
						>
							<span className="text-foreground">{field}</span>
							<Badge
								variant={isMapped ? "success-light" : "destructive-light"}
								size="sm"
							>
								{isMapped ? "Mapped" : "Unmapped"}
							</Badge>
						</div>
					);
				})}
			</div>

			<p className="text-xs text-muted-foreground mt-2">
				Click a row on the left to see sample values
			</p>
		</div>
	);
}

export function DataPreviewPanel({
	selectedColumn,
	mappings,
	analysisResult,
}: DataPreviewPanelProps) {
	if (!selectedColumn) {
		return <MappingSummaryStats mappings={mappings} />;
	}

	const mapping = mappings.find((m) => m.csvColumn === selectedColumn);
	const schemaField = mapping?.schemaField;
	const fieldDef =
		schemaField && schemaField !== "__skip__"
			? CLIENT_SCHEMA_FIELDS[schemaField as keyof typeof CLIENT_SCHEMA_FIELDS]
			: null;

	// Get sample values from analysisResult.sampleData
	const sampleValues: string[] = [];
	if (analysisResult.sampleData) {
		for (const row of analysisResult.sampleData.slice(0, 10)) {
			const val = row[selectedColumn];
			if (val !== undefined && val !== null && val !== "") {
				sampleValues.push(String(val));
			}
		}
	}

	// Detect type mismatches for mapped fields
	const typeMismatches: string[] =
		fieldDef && sampleValues.length > 0
			? detectTypeMismatches(sampleValues, fieldDef).slice(0, 3)
			: [];

	return (
		<div className="space-y-4 p-4">
			<div>
				<h3 className="text-sm font-semibold text-foreground">
					{selectedColumn}
				</h3>
				<p className="text-xs text-muted-foreground mt-0.5">CSV Column</p>
			</div>

			{schemaField && schemaField !== "__skip__" && (
				<div className="space-y-2">
					<div className="flex items-center gap-2">
						<span className="text-xs text-muted-foreground">Mapped to:</span>
						<code className="text-xs font-mono bg-muted px-1.5 py-0.5 rounded">
							{schemaField}
						</code>
					</div>
					{fieldDef && (
						<div className="flex items-center gap-2">
							<Badge
								variant={fieldDef.required ? "primary-light" : "outline"}
								size="sm"
							>
								{fieldDef.required ? "Required" : "Optional"}
							</Badge>
							<span className="text-xs text-muted-foreground">
								{fieldDef.type}
							</span>
						</div>
					)}
					{fieldDef && "options" in fieldDef && fieldDef.options && (
						<div className="text-xs text-muted-foreground">
							<span className="font-medium">Valid options: </span>
							{fieldDef.options.join(", ")}
						</div>
					)}
				</div>
			)}

			{schemaField === "__skip__" && (
				<p className="text-xs text-muted-foreground italic">
					This column will not be imported
				</p>
			)}

			{/* Type mismatch warnings */}
			{typeMismatches.length > 0 && (
				<div className="space-y-1.5">
					{typeMismatches.map((msg, i) => (
						<div
							key={i}
							className="flex items-start gap-1.5 text-xs text-warning"
						>
							<AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" />
							<span>{msg}</span>
						</div>
					))}
				</div>
			)}

			<div className="border-t border-border pt-3">
				<h4 className="text-xs font-semibold text-foreground uppercase tracking-wider mb-2">
					Sample values
				</h4>
				{sampleValues.length > 0 ? (
					<ul className="space-y-1.5">
						{sampleValues.map((val, i) => (
							<li
								key={i}
								className="text-sm text-foreground bg-muted/40 rounded px-2.5 py-1.5 font-mono text-xs break-all"
							>
								{val}
							</li>
						))}
					</ul>
				) : (
					<p className="text-xs text-muted-foreground italic">
						No sample values available
					</p>
				)}
			</div>
		</div>
	);
}
