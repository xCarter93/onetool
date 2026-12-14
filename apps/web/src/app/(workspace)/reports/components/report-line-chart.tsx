"use client";

import React from "react";
import {
	Area,
	AreaChart,
	CartesianGrid,
	ReferenceLine,
	XAxis,
	YAxis,
} from "recharts";
import {
	ChartStripeDefs,
	stripeId,
} from "@/components/charts/chart-stripe-defs";
import {
	ChartConfig,
	ChartContainer,
	ChartTooltip,
} from "@/components/ui/chart";
import { CHART_CATEGORICAL } from "@/lib/chart-colors";
import { formatReportTotal, formatReportValue } from "../report-config";
import { ChartNoData, isChartDataEmpty } from "./chart-no-data";
import {
	type BucketClickHandler,
	bucketElementClick,
} from "./report-bucket-click";
import {
	COMPARE_COLOR,
	COMPARE_KEY,
	hasCompareValues,
	measureLabel,
	ReportChartTooltip,
} from "./report-chart-tooltip";

interface DataPoint {
	name: string;
	value: number;
	/** Same bucket over the comparison range (R11); absent when not comparing. */
	compareValue?: number;
	/** Drill-down key for this bucket; absent on ungrouped results. */
	bucketKey?: string;
	[key: string]: unknown;
}

interface ReportLineChartProps {
	data: DataPoint[];
	total: number;
	groupBy?: string;
	/** Is `total` a dollar amount? Explicit, from the caller — never inferred. */
	totalIsCurrency?: boolean;
	/** Is `total` a ratio percentage? */
	totalIsPercent?: boolean;
	/** Is each item's `value` a dollar amount (vs. a count)? */
	itemValueIsCurrency?: boolean;
	/** Names the comparison series ("Previous period"); absent when not comparing. */
	compareLabel?: string;
	axisLabels?: { x?: string; y?: string };
	targetLine?: number;
	/** Drill-down (R10): opens the records behind the clicked point. */
	onBucketClick?: BucketClickHandler;
}

const AXIS_LABEL_STYLE = { fill: "var(--muted-foreground)", fontSize: 11 };

// This chart's single series used to hardcode the same rgb() value as
// CHART_COLORS.primary[0]; now sourced from the categorical palette so every
// chart shares one validated color system.
const PRIMARY_BLUE = CHART_CATEGORICAL[0];

const DOT_STYLE = {
	r: 5,
	fill: PRIMARY_BLUE,
	stroke: "var(--background)",
	strokeWidth: 2,
} as const;

// Renders as an area chart (viz type value stays "line" — schema/presets/
// saved reports are unchanged; only the label/icon in report-config.ts
// present it as "Area").
export function ReportLineChart({
	data,
	total,
	groupBy,
	totalIsCurrency = false,
	totalIsPercent = false,
	itemValueIsCurrency = false,
	compareLabel,
	axisLabels,
	targetLine,
	onBucketClick,
}: ReportLineChartProps) {
	const patternPrefix = React.useId();
	const handleDotClick = bucketElementClick(onBucketClick);
	const AREA_STRIPE_ID = stripeId(patternPrefix, 0);

	// A 5px dot is too small to click; drilling adds a transparent hit ring.
	const renderDot = handleDotClick
		? (props: unknown) => {
				const { cx, cy, index, payload } = props as {
					cx: number;
					cy: number;
					index: number;
					payload: DataPoint;
				};
				return (
					<g
						key={`dot-${index}`}
						className="cursor-pointer"
						onClick={() => handleDotClick(payload)}
					>
						<circle cx={cx} cy={cy} r={14} fill="transparent" />
						<circle {...DOT_STYLE} cx={cx} cy={cy} />
					</g>
				);
			}
		: DOT_STYLE;

	const showCompare = compareLabel !== undefined && hasCompareValues(data);

	const chartConfig: ChartConfig = {
		value: {
			label: measureLabel(itemValueIsCurrency),
			color: PRIMARY_BLUE,
		},
		...(showCompare
			? { [COMPARE_KEY]: { label: compareLabel, color: COMPARE_COLOR } }
			: {}),
	};

	if (isChartDataEmpty(data)) {
		return <ChartNoData />;
	}

	// Calculate trend
	const trend =
		data.length >= 2 ? data[data.length - 1].value - data[0].value : 0;

	return (
		<div className="flex flex-1 flex-col gap-4">
			{/* Summary stats */}
			<div className="flex items-center justify-between text-sm">
				<span className="text-muted-foreground">{data.length} data points</span>
				<div className="flex items-center gap-3">
					<span className="font-medium text-foreground">
						Total:{" "}
						{formatReportTotal(
							total,
							{ isCurrency: totalIsCurrency, isPercent: totalIsPercent },
							{ compact: true },
						)}
					</span>
					{trend !== 0 && (
						<span
							className={`text-xs ${trend > 0 ? "text-success" : "text-destructive"}`}
						>
							{trend > 0 ? "↑" : "↓"} {Math.abs(trend).toFixed(0)}
						</span>
					)}
				</div>
			</div>

			{/* grow fills a tall canvas; shrink-0 keeps today's height as the floor. */}
			<ChartContainer
				config={chartConfig}
				className="min-h-[300px] w-full shrink-0 grow"
			>
				<AreaChart
					data={data}
					margin={{
						top: 20,
						right: 30,
						left: axisLabels?.y ? 32 : 20,
						bottom: axisLabels?.x ? 36 : 20,
					}}
				>
					<ChartStripeDefs idPrefix={patternPrefix} colors={[PRIMARY_BLUE]} />
					<CartesianGrid
						strokeDasharray="3 3"
						vertical={false}
						stroke="var(--border)"
					/>
					<XAxis
						dataKey="name"
						axisLine={false}
						tickLine={false}
						tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
						tickMargin={10}
						label={
							axisLabels?.x
								? {
										...AXIS_LABEL_STYLE,
										value: axisLabels.x,
										position: "insideBottom",
										offset: -18,
									}
								: undefined
						}
					/>
					<YAxis
						axisLine={false}
						tickLine={false}
						tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
						tickFormatter={(value: number) =>
							formatReportValue(value, itemValueIsCurrency, { compact: true })
						}
						tickMargin={10}
						label={
							axisLabels?.y
								? {
										...AXIS_LABEL_STYLE,
										value: axisLabels.y,
										angle: -90,
										position: "insideLeft",
									}
								: undefined
						}
					/>
					<ChartTooltip
						cursor={{ strokeDasharray: "3 3", stroke: PRIMARY_BLUE }}
						content={<ReportChartTooltip isCurrency={itemValueIsCurrency} />}
					/>
					{/* Solid 2px stroke for the curve, diagonal-stripe pattern (not a
					    gradient) filling the area beneath it. */}
					<Area
						type="monotone"
						dataKey="value"
						stroke={PRIMARY_BLUE}
						strokeWidth={2}
						fill={`url(#${AREA_STRIPE_ID})`}
						connectNulls
						dot={renderDot}
						activeDot={{
							r: 7,
							fill: PRIMARY_BLUE,
							stroke: "var(--background)",
							strokeWidth: 2,
						}}
					/>
					{showCompare && (
						// Dashed muted stroke, no area fill — the current range keeps the fill.
						<Area
							type="monotone"
							dataKey={COMPARE_KEY}
							stroke={COMPARE_COLOR}
							strokeWidth={2}
							strokeDasharray="4 4"
							fill="transparent"
							connectNulls
							dot={false}
							activeDot={false}
						/>
					)}
					{targetLine !== undefined && (
						// extendDomain keeps a goal above the data max visible instead of clipped.
						<ReferenceLine
							y={targetLine}
							ifOverflow="extendDomain"
							stroke="var(--muted-foreground)"
							strokeDasharray="4 4"
							strokeOpacity={0.6}
						/>
					)}
				</AreaChart>
			</ChartContainer>
		</div>
	);
}
