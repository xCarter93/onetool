// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import "@testing-library/jest-dom/vitest";

afterEach(() => cleanup());

// jsdom has no ResizeObserver; recharts' ResponsiveContainer needs one to
// mount. Scoped to this file (save/restore) so it can't leak into other
// test files sharing the same worker.
class ResizeObserverStub {
	observe() {}
	unobserve() {}
	disconnect() {}
}
const originalResizeObserver = globalThis.ResizeObserver;
let originalOffsetWidth: PropertyDescriptor | undefined;
let originalOffsetHeight: PropertyDescriptor | undefined;
let originalGetBoundingClientRect: PropertyDescriptor | undefined;
beforeAll(() => {
	globalThis.ResizeObserver = ResizeObserverStub;
	originalOffsetWidth = Object.getOwnPropertyDescriptor(
		HTMLElement.prototype,
		"offsetWidth",
	);
	originalOffsetHeight = Object.getOwnPropertyDescriptor(
		HTMLElement.prototype,
		"offsetHeight",
	);
	originalGetBoundingClientRect = Object.getOwnPropertyDescriptor(
		HTMLElement.prototype,
		"getBoundingClientRect",
	);
	// Give recharts a real box: jsdom reports 0x0 otherwise, so bars/ticks
	// never render — needed now that the legend (which rendered outside the
	// measured chart area) is gone and assertions read the SVG itself.
	Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
		configurable: true,
		value: 600,
	});
	Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
		configurable: true,
		value: 400,
	});
	Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
		configurable: true,
		value: () => ({
			width: 600,
			height: 400,
			top: 0,
			left: 0,
			right: 600,
			bottom: 400,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		}),
	});
});
afterAll(() => {
	globalThis.ResizeObserver = originalResizeObserver;
	if (originalOffsetWidth)
		Object.defineProperty(
			HTMLElement.prototype,
			"offsetWidth",
			originalOffsetWidth,
		);
	if (originalOffsetHeight)
		Object.defineProperty(
			HTMLElement.prototype,
			"offsetHeight",
			originalOffsetHeight,
		);
	// getBoundingClientRect is inherited from Element.prototype, so there is no
	// HTMLElement descriptor to restore — deleting the stub restores inheritance.
	if (originalGetBoundingClientRect) {
		Object.defineProperty(
			HTMLElement.prototype,
			"getBoundingClientRect",
			originalGetBoundingClientRect,
		);
	} else {
		delete (HTMLElement.prototype as Partial<HTMLElement>)
			.getBoundingClientRect;
	}
});

import { ReportBarChart } from "../report-bar-chart";

/** Value-axis tick labels (the ones formatted by `formatValue`/itemValueIsCurrency). */
function tickTexts(container: HTMLElement): string[] {
	return Array.from(
		container.querySelectorAll(".recharts-cartesian-axis-tick-value"),
	).map((el) => el.textContent ?? "");
}

describe("ReportBarChart", () => {
	it("fills a height-constrained canvas: flex-fill root, growable chart box", () => {
		const { container } = render(
			<ReportBarChart
				data={[{ name: "Pending", value: 5 }]}
				total={5}
				entityType="tasks"
				groupBy="status"
			/>,
		);
		const chart = container.querySelector('[data-slot="chart"]');
		expect(chart).toHaveClass("grow", "shrink-0", "min-h-[300px]");
		expect(chart?.parentElement).toHaveClass("flex", "flex-1", "flex-col");
	});

	// Slice 3-D3: the per-item HTML legend was removed (the data table now
	// renders beneath the chart and carries labels/values). These assertions
	// are re-anchored to the header total and the rendered bars/axis ticks.
	it("count report (tasks by status): Total is the plain record count, one bar per category, no $ on the value axis", () => {
		const { container } = render(
			<ReportBarChart
				data={[
					{ name: "Pending", value: 5 },
					{ name: "Completed", value: 7 },
				]}
				total={12}
				entityType="tasks"
				groupBy="status"
				totalIsCurrency={false}
				itemValueIsCurrency={false}
			/>,
		);

		expect(screen.getByText("Total: 12")).toBeInTheDocument();
		expect(container.querySelectorAll(".recharts-bar-rectangle")).toHaveLength(
			2,
		);
		expect(tickTexts(container).some((t) => t.includes("$"))).toBe(false);
	});

	it("revenue report (invoices by status): Total comes from the $ total prop, not a reduce over item counts; bars stay count-formatted", () => {
		const { container } = render(
			<ReportBarChart
				data={[
					{ name: "Paid", value: 8 },
					{ name: "Sent", value: 4 },
				]}
				total={40000}
				entityType="invoices"
				groupBy="status"
				totalIsCurrency={true}
				itemValueIsCurrency={false}
			/>,
		);

		// Regression: 12 invoices (8 + 4) worth $40,000 must render "Total:
		// $40K", never a currency-formatted "$12" derived from the record count.
		expect(screen.getByText("Total: $40K")).toBeInTheDocument();
		expect(screen.queryByText("Total: $12")).not.toBeInTheDocument();
		expect(container.querySelectorAll(".recharts-bar-rectangle")).toHaveLength(
			2,
		);
		// Status-grouped: item values are counts, not currency — the value axis
		// must not show $ even though the header total is currency.
		expect(tickTexts(container).some((t) => t.includes("$"))).toBe(false);
	});

	it("revenue-by-month report: item values are currency-formatted (value axis shows $, not raw counts)", () => {
		const { container } = render(
			<ReportBarChart
				data={[{ name: "2026-06", value: 12345 }]}
				total={12345}
				entityType="invoices"
				groupBy="month"
				totalIsCurrency={true}
				itemValueIsCurrency={true}
			/>,
		);

		expect(screen.getByText("Total: $12.3K")).toBeInTheDocument();
		expect(tickTexts(container).some((t) => t.includes("$"))).toBe(true);
	});

	it("all-zero data renders the no-data hint instead of a blank canvas", () => {
		render(
			<ReportBarChart
				data={[
					{ name: "Pending", value: 0 },
					{ name: "Completed", value: 0 },
				]}
				total={0}
				entityType="tasks"
				groupBy="status"
			/>,
		);
		expect(
			screen.getByText("No data for this date range."),
		).toBeInTheDocument();
	});

	it("empty data array renders the no-data hint", () => {
		render(
			<ReportBarChart
				data={[]}
				total={0}
				entityType="tasks"
				groupBy="status"
			/>,
		);
		expect(
			screen.getByText("No data for this date range."),
		).toBeInTheDocument();
	});

	describe("segmented (stacked) mode", () => {
		const stackedData = [
			{ name: "Jan", value: 8, paid: 5, unpaid: 3 },
			{ name: "Feb", value: 6, paid: 4, unpaid: 2 },
		];
		const segments = [
			{ key: "paid", label: "Paid" },
			{ key: "unpaid", label: "Unpaid" },
		];

		it("renders one stacked rect per segment per bucket, keyed by segment", () => {
			const { container } = render(
				<ReportBarChart
					data={stackedData}
					total={14}
					entityType="invoices"
					groupBy="month"
					segments={segments}
				/>,
			);

			// 2 buckets x 2 segments — not the 2 rects the single-series path renders.
			expect(
				container.querySelectorAll(".recharts-bar-rectangle"),
			).toHaveLength(4);
			expect(container.querySelectorAll(".recharts-bar")).toHaveLength(2);
		});

		it("chartConfig is keyed by segment key so tooltip/legend machinery resolves segment labels", () => {
			const { container } = render(
				<ReportBarChart
					data={stackedData}
					total={14}
					entityType="invoices"
					groupBy="month"
					segments={segments}
				/>,
			);

			const style = container.querySelector("style")?.textContent ?? "";
			expect(style).toContain("--color-paid:");
			expect(style).toContain("--color-unpaid:");
			// Category names must NOT be config keys in stacked mode.
			expect(style).not.toContain("--color-Jan:");
		});

		it("without the segments prop the single-series path is unchanged", () => {
			const { container } = render(
				<ReportBarChart
					data={stackedData}
					total={14}
					entityType="invoices"
					groupBy="month"
				/>,
			);

			expect(
				container.querySelectorAll(".recharts-bar-rectangle"),
			).toHaveLength(2);
			expect(container.querySelectorAll(".recharts-bar")).toHaveLength(1);
		});
	});

	describe("bucket drill-down", () => {
		const buckets = [
			{ name: "Paid", value: 5, bucketKey: "paid" },
			{ name: "Sent", value: 3, bucketKey: "sent" },
		];

		it("clicking a bar opens that bucket", () => {
			const onBucketClick = vi.fn();
			const { container } = render(
				<ReportBarChart
					data={buckets}
					total={8}
					entityType="invoices"
					groupBy="status"
					onBucketClick={onBucketClick}
				/>,
			);

			fireEvent.click(container.querySelectorAll(".recharts-bar-rectangle")[1]);
			expect(onBucketClick).toHaveBeenCalledWith("sent", "Sent");
		});

		it("a point the pipeline gave no bucketKey is not clickable", () => {
			const onBucketClick = vi.fn();
			const { container } = render(
				<ReportBarChart
					data={[{ name: "Total", value: 8 }]}
					total={8}
					entityType="invoices"
					groupBy="status"
					onBucketClick={onBucketClick}
				/>,
			);

			fireEvent.click(container.querySelector(".recharts-bar-rectangle")!);
			expect(onBucketClick).not.toHaveBeenCalled();
		});
	});

	describe("axisLabels + targetLine", () => {
		const data = [
			{ name: "Pending", value: 5 },
			{ name: "Completed", value: 7 },
		];

		it("axisLabels renders both axis titles in the SVG", () => {
			const { container } = render(
				<ReportBarChart
					data={data}
					total={12}
					entityType="tasks"
					groupBy="status"
					axisLabels={{ x: "Count of records", y: "Status" }}
				/>,
			);

			expect(container.textContent).toContain("Count of records");
			expect(container.textContent).toContain("Status");
		});

		it("no axisLabels prop renders no axis titles", () => {
			const { container } = render(
				<ReportBarChart
					data={data}
					total={12}
					entityType="tasks"
					groupBy="status"
				/>,
			);

			expect(container.textContent).not.toContain("Count of records");
		});

		it("targetLine renders a reference line, even above the data max", () => {
			const { container } = render(
				<ReportBarChart
					data={data}
					total={12}
					entityType="tasks"
					groupBy="status"
					targetLine={50}
				/>,
			);

			expect(
				container.querySelectorAll(".recharts-reference-line"),
			).toHaveLength(1);
		});

		it("no targetLine prop renders no reference line", () => {
			const { container } = render(
				<ReportBarChart
					data={data}
					total={12}
					entityType="tasks"
					groupBy="status"
				/>,
			);

			expect(
				container.querySelectorAll(".recharts-reference-line"),
			).toHaveLength(0);
		});
	});
});

describe("ReportBarChart — comparison series (R11)", () => {
	const compared = [
		{ name: "Pending", value: 5, compareValue: 3 },
		{ name: "Completed", value: 7, compareValue: 9 },
	];

	it("draws a second bar per bucket when the points carry compareValue", () => {
		const { container } = render(
			<ReportBarChart
				data={compared}
				total={12}
				entityType="tasks"
				groupBy="status"
				compareLabel="Previous period"
			/>,
		);

		expect(container.querySelectorAll(".recharts-bar-rectangle")).toHaveLength(
			4,
		);
	});

	it("no comparison label: only the current series draws", () => {
		const { container } = render(
			<ReportBarChart
				data={compared}
				total={12}
				entityType="tasks"
				groupBy="status"
			/>,
		);

		expect(container.querySelectorAll(".recharts-bar-rectangle")).toHaveLength(
			2,
		);
	});

	it("stacked segments own the second encoding, so no comparison bars render", () => {
		const { container } = render(
			<ReportBarChart
				data={[
					{ name: "Pending", value: 5, compareValue: 3, active: 3, done: 2 },
					{ name: "Completed", value: 7, compareValue: 9, active: 4, done: 3 },
				]}
				total={12}
				entityType="tasks"
				groupBy="status"
				segments={[
					{ key: "active", label: "Active" },
					{ key: "done", label: "Done" },
				]}
				compareLabel="Previous period"
			/>,
		);

		// Two buckets × two segments — a comparison bar would make six.
		expect(container.querySelectorAll(".recharts-bar-rectangle")).toHaveLength(
			4,
		);
	});
});
