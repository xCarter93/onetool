"use client";

import React from "react";
import { Cell, Pie, PieChart, ResponsiveContainer, Sector } from "recharts";
import {
	ChartStripeDefs,
	stripeId,
} from "@/components/charts/chart-stripe-defs";
import { ChartContainer, ChartTooltip } from "@/components/ui/chart";
import { CHART_CATEGORICAL, getChartColor } from "@/lib/chart-colors";
import { formatReportTotal } from "../report-config";
import { ChartNoData, isChartDataEmpty } from "./chart-no-data";
import {
	type BucketClickHandler,
	bucketElementClick,
} from "./report-bucket-click";
import { ReportChartTooltip, reportChartConfig } from "./report-chart-tooltip";

interface DataPoint {
	name: string;
	value: number;
	/** Drill-down key for this bucket; absent on ungrouped results. */
	bucketKey?: string;
	[key: string]: unknown;
}

interface ReportPieChartProps {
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
	/** Drill-down (R10): opens the records behind the clicked slice. */
	onBucketClick?: BucketClickHandler;
}

export function ReportPieChart({
	data,
	total,
	totalIsCurrency = false,
	totalIsPercent = false,
	itemValueIsCurrency = false,
	onBucketClick,
}: ReportPieChartProps) {
	const [activeIndex, setActiveIndex] = React.useState<number | undefined>();
	const patternPrefix = React.useId();
	const handleSliceClick = bucketElementClick(onBucketClick);

	const chartConfig = reportChartConfig(
		data.map((item) => item.name),
		itemValueIsCurrency,
	);

	if (isChartDataEmpty(data)) {
		return <ChartNoData />;
	}

	const onPieEnter = (_: unknown, index: number) => {
		setActiveIndex(index);
	};

	const onPieLeave = () => {
		setActiveIndex(undefined);
	};

	interface ActiveShapeProps {
		cx: number;
		cy: number;
		innerRadius: number;
		outerRadius: number;
		startAngle: number;
		endAngle: number;
		fill: string;
		payload: DataPoint;
		percent: number;
	}

	const renderActiveShape = (props: unknown) => {
		const {
			cx,
			cy,
			innerRadius,
			outerRadius,
			startAngle,
			endAngle,
			fill,
			payload,
			percent,
		} = props as ActiveShapeProps;

		return (
			<g>
				<Sector
					cx={cx}
					cy={cy}
					innerRadius={innerRadius}
					outerRadius={outerRadius + 8}
					startAngle={startAngle}
					endAngle={endAngle}
					fill={fill}
				/>
				<text
					x={cx}
					y={cy - 10}
					textAnchor="middle"
					fill="var(--foreground)"
					className="text-sm font-medium"
				>
					{payload.name}
				</text>
				<text
					x={cx}
					y={cy + 10}
					textAnchor="middle"
					fill="var(--muted-foreground)"
					className="text-xs"
				>
					{`${(percent * 100).toFixed(1)}%`}
				</text>
			</g>
		);
	};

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

			{/* grow fills a tall canvas; shrink-0 keeps 420px as the floor — the % radii follow. */}
			<ChartContainer
				config={chartConfig}
				className="h-[420px] w-full shrink-0 grow"
			>
				<PieChart>
					<ChartStripeDefs
						idPrefix={patternPrefix}
						colors={data.map((_, index) =>
							getChartColor(index, CHART_CATEGORICAL),
						)}
					/>
					<Pie
						data={data}
						cx="50%"
						cy="50%"
						innerRadius="55%"
						outerRadius="85%"
						paddingAngle={2}
						dataKey="value"
						nameKey="name"
						activeShape={renderActiveShape}
						onMouseEnter={onPieEnter}
						onMouseLeave={onPieLeave}
						onClick={handleSliceClick}
						className={handleSliceClick ? "cursor-pointer" : undefined}
						// recharts 3.8.0 animated Pie paints no sectors on initial
						// mount — keep animation off until a fixed release is verified.
						isAnimationActive={false}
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
					</Pie>
					{/* nameKey: pie payloads are named after the bucket, which the heading already shows. */}
					<ChartTooltip
						content={
							<ReportChartTooltip
								nameKey="value"
								isCurrency={itemValueIsCurrency}
							/>
						}
					/>
				</PieChart>
			</ChartContainer>
		</div>
	);
}
