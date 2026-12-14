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
beforeAll(() => {
	globalThis.ResizeObserver = ResizeObserverStub;
});
afterAll(() => {
	globalThis.ResizeObserver = originalResizeObserver;
});

import { ReportTable } from "../report-table";

describe("ReportTable", () => {
	it("a grouped table still labels its rows by the grouping", () => {
		render(
			<ReportTable
				data={[{ name: "Active", value: 7 }]}
				total={7}
				entityType="clients"
				groupBy="status"
			/>,
		);

		expect(
			screen.getByRole("columnheader", { name: "Status" }),
		).toBeInTheDocument();
	});

	it("count report (clients by status): Total is the plain record count", () => {
		render(
			<ReportTable
				data={[
					{ name: "Active", value: 7 },
					{ name: "Lead", value: 3 },
				]}
				total={10}
				entityType="clients"
				groupBy="status"
				totalIsCurrency={false}
			/>,
		);

		expect(screen.getByText("Total: 10")).toBeInTheDocument();
	});

	it("revenue report (invoices by status): Total is the $ total prop, not a reduce over item counts", () => {
		render(
			<ReportTable
				data={[
					{ name: "Paid", value: 8, totalValue: 35000 },
					{ name: "Sent", value: 4, totalValue: 5000 },
				]}
				total={40000}
				entityType="invoices"
				groupBy="status"
				totalIsCurrency={true}
			/>,
		);

		// Regression: 12 invoices (8 + 4) worth $40,000 must render "Total:
		// $40,000", never "Total: $12" (the old code did
		// `data.reduce((sum, d) => sum + d.value, 0)` — a record count —
		// then formatted THAT as currency).
		expect(screen.getByText("Total: $40,000")).toBeInTheDocument();
		expect(screen.queryByText("Total: $12")).not.toBeInTheDocument();
		expect(screen.queryByText("Total: 12")).not.toBeInTheDocument();
	});

	it("per-item dollar Value column always formats as currency (no magnitude threshold)", () => {
		render(
			<ReportTable
				data={[{ name: "Draft", value: 1, totalValue: 50 }]}
				total={50}
				entityType="invoices"
				groupBy="status"
				totalIsCurrency={true}
			/>,
		);

		// $50 is under the old ">100" heuristic threshold and would have
		// rendered as the bare number "50" instead of "$50".
		expect(screen.getByText("$50")).toBeInTheDocument();
	});

	it("the value column header names the metric when the caller passes one", () => {
		render(
			<ReportTable
				data={[{ name: "Paid", value: 8, totalValue: 35000 }]}
				total={35000}
				entityType="invoices"
				groupBy="status"
				totalIsCurrency
				valueHeader="Sum of Total"
			/>,
		);

		expect(
			screen.getByRole("columnheader", { name: "Sum of Total" }),
		).toBeInTheDocument();
		expect(screen.queryByRole("columnheader", { name: "Count" })).toBeNull();
	});

	it("the value column header falls back to Count", () => {
		render(
			<ReportTable
				data={[{ name: "Active", value: 7 }]}
				total={7}
				entityType="clients"
				groupBy="status"
			/>,
		);

		expect(
			screen.getByRole("columnheader", { name: "Count" }),
		).toBeInTheDocument();
	});

	describe("aggregated value column currency", () => {
		it("itemValueIsCurrency: value cells and the average render as dollars", () => {
			render(
				<ReportTable
					data={[
						{ name: "Jan 2026", value: 1000 },
						{ name: "Feb 2026", value: 500 },
					]}
					total={1500}
					entityType="invoices"
					groupBy="month"
					totalIsCurrency
					itemValueIsCurrency
					valueHeader="Sum of Total"
				/>,
			);

			expect(screen.getByText("$1,000")).toBeInTheDocument();
			expect(screen.getByText("$500")).toBeInTheDocument();
			expect(
				screen.getByText("Average: $750 per category"),
			).toBeInTheDocument();
		});

		it("no flag: value cells stay counts and the average keeps its decimal", () => {
			render(
				<ReportTable
					data={[
						{ name: "Active", value: 1000 },
						{ name: "Lead", value: 500 },
					]}
					total={1500}
					entityType="clients"
					groupBy="status"
				/>,
			);

			expect(screen.getByText("1,000")).toBeInTheDocument();
			expect(screen.getByText("500")).toBeInTheDocument();
			expect(
				screen.getByText("Average: 750.0 per category"),
			).toBeInTheDocument();
		});
	});

	describe("detail mode", () => {
		it("renders column headers and formats cells by type (currency, timestamp, boolean, null)", () => {
			render(
				<ReportTable
					data={[]}
					total={2}
					entityType="invoices"
					detail={{
						columns: [
							{
								field: "invoiceNumber",
								label: "Invoice Number",
								type: "string",
							},
							{ field: "total", label: "Total", type: "currency" },
							{ field: "issuedDate", label: "Issued Date", type: "timestamp" },
							{ field: "isActive", label: "Active", type: "boolean" },
						],
						rows: [
							{
								invoiceNumber: "INV-001",
								total: 1200.5,
								issuedDate: new Date(2026, 0, 15).getTime(),
								isActive: true,
							},
							{
								invoiceNumber: "INV-002",
								total: null,
								issuedDate: null,
								isActive: false,
							},
						],
						totalMatched: 2,
						rowsTruncated: false,
					}}
				/>,
			);

			expect(screen.getByText("Invoice Number")).toBeInTheDocument();
			expect(screen.getByText("Total")).toBeInTheDocument();
			expect(screen.getByText("Issued Date")).toBeInTheDocument();
			expect(screen.getByText("Active")).toBeInTheDocument();

			expect(screen.getByText("INV-001")).toBeInTheDocument();
			// Detail rows are record-level amounts — exact cents, like the CSV export.
			expect(screen.getByText("$1,200.50")).toBeInTheDocument();
			expect(screen.getByText("Jan 15, 2026")).toBeInTheDocument();
			expect(screen.getByText("Yes")).toBeInTheDocument();

			expect(screen.getByText("INV-002")).toBeInTheDocument();
			expect(screen.getByText("No")).toBeInTheDocument();
			expect(screen.getAllByText("—").length).toBe(2);
		});

		it("shows the truncation line when rowsTruncated is true", () => {
			render(
				<ReportTable
					data={[]}
					total={500}
					entityType="clients"
					detail={{
						columns: [
							{ field: "companyName", label: "Company Name", type: "string" },
						],
						rows: [{ companyName: "Acme" }],
						totalMatched: 500,
						rowsTruncated: true,
					}}
				/>,
			);

			expect(
				screen.getByText("Showing first 1 of 500 records."),
			).toBeInTheDocument();
		});
	});
});

describe("ReportTable — bucket drill-down", () => {
	const rows = [
		{ name: "Active", value: 5, bucketKey: "active" },
		{ name: "Lead", value: 3 },
	];

	it("a row with a bucketKey becomes a button that opens it", () => {
		const onBucketClick = vi.fn();
		render(
			<ReportTable
				data={rows}
				total={8}
				entityType="clients"
				groupBy="status"
				onBucketClick={onBucketClick}
			/>,
		);

		fireEvent.click(screen.getByRole("button", { name: "Active" }));
		expect(onBucketClick).toHaveBeenCalledWith("active", "Active");
		// No bucketKey means no drillable scope, so the label stays plain text.
		expect(
			screen.queryByRole("button", { name: "Lead" }),
		).not.toBeInTheDocument();
	});

	it("without a handler the labels stay plain text", () => {
		render(
			<ReportTable
				data={rows}
				total={8}
				entityType="clients"
				groupBy="status"
			/>,
		);

		expect(screen.queryByRole("button")).not.toBeInTheDocument();
	});
});

describe("ReportTable — comparison columns (R11)", () => {
	it("adds Previous and Change only when the points carry comparison values", () => {
		render(
			<ReportTable
				data={[
					{ name: "Active", value: 12, compareValue: 10 },
					{ name: "Lead", value: 5, compareValue: 8 },
				]}
				total={17}
				entityType="clients"
				groupBy="status"
				compareLabel="Previous period"
			/>,
		);

		expect(
			screen.getByRole("columnheader", { name: "Previous" }),
		).toBeInTheDocument();
		expect(
			screen.getByRole("columnheader", { name: "Change" }),
		).toBeInTheDocument();
		expect(screen.getByText("+20.0%")).toBeInTheDocument();
		expect(screen.getByText("-37.5%")).toBeInTheDocument();
	});

	it("no comparison label: the columns stay off", () => {
		render(
			<ReportTable
				data={[{ name: "Active", value: 12, compareValue: 10 }]}
				total={12}
				entityType="clients"
				groupBy="status"
			/>,
		);

		expect(screen.queryByRole("columnheader", { name: "Previous" })).toBeNull();
		expect(screen.queryByRole("columnheader", { name: "Change" })).toBeNull();
	});

	it("a zero previous value has no percent to show, so Change reads —", () => {
		render(
			<ReportTable
				data={[{ name: "Active", value: 12, compareValue: 0 }]}
				total={12}
				entityType="clients"
				groupBy="status"
				compareLabel="Previous period"
			/>,
		);

		expect(screen.getByText("—")).toBeInTheDocument();
	});
});
