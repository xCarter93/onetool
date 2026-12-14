"use client";

import React from "react";
import { Cell, PolarGrid, RadialBar, RadialBarChart } from "recharts";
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

interface ReportRadialChartProps {
	data: DataPoint[];
	total: number;
	groupBy?: string;
	entityType: string;
	totalIsCurrency?: boolean;
	/** Is `total` a ratio percentage? */
	totalIsPercent?: boolean;
	itemValueIsCurrency?: boolean;
	/** Drill-down (R10): opens the records behind the clicked arc. */
	onBucketClick?: BucketClickHandler;
}

/** One radial bar per category, stripe fill + solid stroke like ReportBarChart. */
export function ReportRadialChart({
	data,
	total,
	totalIsCurrency = false,
	totalIsPercent = false,
	itemValueIsCurrency = false,
	onBucketClick,
}: ReportRadialChartProps) {
	const patternPrefix = React.useId();
	const handleArcClick = bucketElementClick(onBucketClick);
	const chartConfig = reportChartConfig(
		data.map((item) => item.name),
		itemValueIsCurrency,
	);

	if (isChartDataEmpty(data)) {
		return <ChartNoData />;
	}

	const chartData = data.map((item, index) => ({
		...item,
		fill: `url(#${stripeId(patternPrefix, index)})`,
	}));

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
				<RadialBarChart
					data={chartData}
					innerRadius="20%"
					outerRadius="90%"
					startAngle={90}
					endAngle={-270}
				>
					<ChartStripeDefs
						idPrefix={patternPrefix}
						colors={data.map((_, index) =>
							getChartColor(index, CHART_CATEGORICAL),
						)}
					/>
					<PolarGrid
						stroke="var(--border)"
						gridType="circle"
						radialLines={false}
					/>
					<ChartTooltip
						content={<ReportChartTooltip isCurrency={itemValueIsCurrency} />}
					/>
					{/* recharts 3.8.0 animated Pie/RadialBar (shared polar animation
					    path) paints no sectors on initial mount — keep animation off
					    until a fixed release is verified. */}
					<RadialBar
						dataKey="value"
						background
						cornerRadius={4}
						isAnimationActive={false}
						onClick={handleArcClick}
						className={handleArcClick ? "cursor-pointer" : undefined}
					>
						{chartData.map((entry, index) => (
							<Cell
								key={`cell-${index}`}
								fill={entry.fill}
								stroke={getChartColor(index, CHART_CATEGORICAL)}
								strokeWidth={1}
							/>
						))}
					</RadialBar>
				</RadialBarChart>
			</ChartContainer>
		</div>
	);
}
