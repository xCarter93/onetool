"use client";

import React from "react";
import {
	Bar,
	BarChart,
	CartesianGrid,
	Cell,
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
import { CHART_CATEGORICAL, getChartColor } from "@/lib/chart-colors";
import { formatReportTotal, formatReportValue } from "../report-config";
import { ChartNoData, isChartDataEmpty } from "./chart-no-data";
import {
	type BucketClickHandler,
	bucketElementClick,
} from "./report-bucket-click";
import {
	COMPARE_COLOR,
	COMPARE_FILL,
	COMPARE_KEY,
	chartConfigKeys,
	hasCompareValues,
	ReportChartTooltip,
	reportChartConfig,
} from "./report-chart-tooltip";

interface DataPoint {
	name: string;
	value: number;
	totalValue?: number;
	/** Same bucket over the comparison range (R11); absent when not comparing. */
	compareValue?: number;
	/** Drill-down key for this bucket; absent on ungrouped results. */
	bucketKey?: string;
	[key: string]: unknown;
}

const AXIS_LABEL_STYLE = { fill: "var(--muted-foreground)", fontSize: 11 };

interface SegmentMeta {
	key: string;
	label: string;
}

interface ReportColumnChartProps {
	data: DataPoint[];
	total: number;
	groupBy?: string;
	entityType: string;
	/** Is `total` a dollar amount? Explicit, from the caller — see getReportValueTypes. */
	totalIsCurrency?: boolean;
	/** Is `total` a ratio percentage? */
	totalIsPercent?: boolean;
	/** Is each item's `value` a dollar amount (vs. a count)? */
	itemValueIsCurrency?: boolean;
	/** Stacked mode: one bar per segment, read from wide rows keyed by segment key. */
	segments?: SegmentMeta[];
	/** Names the comparison series ("Previous period"); absent when not comparing. */
	compareLabel?: string;
	axisLabels?: { x?: string; y?: string };
	targetLine?: number;
	/** Drill-down (R10): opens the records behind the clicked column. */
	onBucketClick?: BucketClickHandler;
}

/** Vertical bars — category names on the X axis, numeric value on the Y
 * axis. Prefer this over ReportBarChart for time buckets (months, weeks). */
export function ReportColumnChart({
	data,
	total,
	totalIsCurrency = false,
	totalIsPercent = false,
	itemValueIsCurrency = false,
	segments,
	compareLabel,
	axisLabels,
	targetLine,
	onBucketClick,
}: ReportColumnChartProps) {
	const patternPrefix = React.useId();
	const handleBarClick = bucketElementClick(onBucketClick);
	const stacked = segments !== undefined && segments.length > 0;

	const segmentConfigKeys = chartConfigKeys(segments?.map((s) => s.key) ?? []);

	// Segments already own the second encoding slot, so the two never coexist.
	const showCompare =
		compareLabel !== undefined && !stacked && hasCompareValues(data);

	const chartConfig: ChartConfig = stacked
		? segments.reduce((acc, segment, index) => {
				acc[segmentConfigKeys[index]] = {
					label: segment.label,
					color: getChartColor(index, CHART_CATEGORICAL),
				};
				return acc;
			}, {} as ChartConfig)
		: reportChartConfig(
				data.map((item) => item.name),
				itemValueIsCurrency,
				showCompare ? compareLabel : undefined,
			);

	const seriesColors = Array.from(
		{ length: stacked ? segments.length : data.length },
		(_, index) => getChartColor(index, CHART_CATEGORICAL),
	);

	const formatValue = (value: number) =>
		formatReportValue(value, itemValueIsCurrency, { compact: true });

	if (isChartDataEmpty(data)) {
		return <ChartNoData />;
	}

	return (
		<div className="flex flex-1 flex-col gap-4">
			{/* Summary stats */}
			<div className="flex items-center justify-between text-sm">
				<span className="text-muted-foreground">{data.length} categories</span>
				<span className="font-medium text-foreground">
					Total:{" "}
					{formatReportTotal(
						total,
						{ isCurrency: totalIsCurrency, isPercent: totalIsPercent },
						{ compact: true },
					)}
				</span>
			</div>

			{/* grow fills a tall canvas; shrink-0 keeps today's height as the floor. */}
			<ChartContainer
				config={chartConfig}
				className="min-h-[300px] w-full shrink-0 grow"
			>
				<BarChart
					data={data}
					margin={{
						top: 20,
						right: 20,
						left: axisLabels?.y ? 24 : 10,
						bottom: axisLabels?.x ? 28 : 5,
					}}
				>
					<ChartStripeDefs idPrefix={patternPrefix} colors={seriesColors} />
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
										offset: -14,
									}
								: undefined
						}
					/>
					<YAxis
						axisLine={false}
						tickLine={false}
						tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
						tickFormatter={(value) => formatValue(value)}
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
						cursor={{ fill: "var(--muted)", opacity: 0.2 }}
						content={<ReportChartTooltip isCurrency={itemValueIsCurrency} />}
					/>
					{stacked ? (
						segments.map((segment, index) => {
							const color = getChartColor(index, CHART_CATEGORICAL);
							return (
								// Solid series fill so the tooltip chip gets a real color; the Cells
								// paint the stripe pattern. Radius is dropped — it would round
								// joints mid-stack.
								<Bar
									key={segment.key}
									dataKey={segment.key}
									// Payload name, not the raw data key — that's what resolves the config entry.
									name={segmentConfigKeys[index]}
									stackId="segments"
									maxBarSize={48}
									fill={color}
									onClick={handleBarClick}
									className={handleBarClick ? "cursor-pointer" : undefined}
								>
									{data.map((entry, bucketIndex) => (
										<Cell
											key={`cell-${segment.key}-${bucketIndex}`}
											fill={`url(#${stripeId(patternPrefix, index)})`}
											stroke={color}
											strokeWidth={1}
										/>
									))}
								</Bar>
							);
						})
					) : (
						<Bar
							dataKey="value"
							radius={[4, 4, 0, 0]}
							maxBarSize={48}
							onClick={handleBarClick}
							className={handleBarClick ? "cursor-pointer" : undefined}
						>
							{data.map((entry, index) => {
								const color = getChartColor(index, CHART_CATEGORICAL);
								return (
									<Cell
										key={`cell-${index}`}
										fill={`url(#${stripeId(patternPrefix, index)})`}
										stroke={color}
										strokeWidth={1}
									/>
								);
							})}
						</Bar>
					)}
					{showCompare && (
						// Flat muted fill, no stripe — the current range keeps the texture.
						<Bar
							dataKey={COMPARE_KEY}
							radius={[4, 4, 0, 0]}
							maxBarSize={48}
							fill={COMPARE_FILL}
							stroke={COMPARE_COLOR}
							strokeWidth={1}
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
				</BarChart>
			</ChartContainer>
		</div>
	);
}
