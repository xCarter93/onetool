"use client";

import React from "react";
import {
	PolarAngleAxis,
	PolarGrid,
	PolarRadiusAxis,
	Radar,
	RadarChart,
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
import { formatReportTotal } from "../report-config";
import { ChartNoData, isChartDataEmpty } from "./chart-no-data";
import { measureLabel, ReportChartTooltip } from "./report-chart-tooltip";

interface DataPoint {
	name: string;
	value: number;
	[key: string]: unknown;
}

interface ReportRadarChartProps {
	data: DataPoint[];
	total: number;
	groupBy?: string;
	entityType: string;
	totalIsCurrency?: boolean;
	/** Is `total` a ratio percentage? */
	totalIsPercent?: boolean;
	itemValueIsCurrency?: boolean;
}

const RADAR_MIN_BUCKETS = 3;
const RADAR_COLOR = getChartColor(0, CHART_CATEGORICAL);

/** Single series over the category buckets. Radar reads poorly with fewer
 * than 3 axes, so callers should steer toward another chart type below that. */
export function ReportRadarChart({
	data,
	total,
	totalIsCurrency = false,
	totalIsPercent = false,
	itemValueIsCurrency = false,
}: ReportRadarChartProps) {
	const patternPrefix = React.useId();
	const RADAR_STRIPE_ID = stripeId(patternPrefix, 0);

	const chartConfig: ChartConfig = {
		value: {
			label: measureLabel(itemValueIsCurrency),
			color: RADAR_COLOR,
		},
	};

	if (isChartDataEmpty(data)) {
		return <ChartNoData />;
	}

	if (data.length < RADAR_MIN_BUCKETS) {
		return (
			<ChartNoData
				message="Radar needs at least three groups — try another chart type."
				detail="Pick bar, column, or pie for fewer categories."
			/>
		);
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

			{/* grow fills a tall canvas; shrink-0 keeps 420px as the floor — the % radii follow. */}
			<ChartContainer
				config={chartConfig}
				className="h-[420px] w-full shrink-0 grow"
			>
				<RadarChart data={data} outerRadius="80%">
					<ChartStripeDefs idPrefix={patternPrefix} colors={[RADAR_COLOR]} />
					<PolarGrid stroke="var(--border)" />
					<PolarAngleAxis
						dataKey="name"
						tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
					/>
					<PolarRadiusAxis
						tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
						axisLine={false}
					/>
					<ChartTooltip
						content={<ReportChartTooltip isCurrency={itemValueIsCurrency} />}
					/>
					<Radar
						dataKey="value"
						fill={`url(#${RADAR_STRIPE_ID})`}
						stroke={RADAR_COLOR}
						strokeWidth={2}
						fillOpacity={1}
					/>
				</RadarChart>
			</ChartContainer>
		</div>
	);
}
