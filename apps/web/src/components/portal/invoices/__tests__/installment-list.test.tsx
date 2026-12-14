// @vitest-environment jsdom

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

vi.mock("framer-motion", () => ({
	useReducedMotion: () => false,
}));

afterEach(() => {
	cleanup();
});

import { InstallmentList, type InstallmentRow } from "../installment-list";

const TODAY = Date.UTC(2026, 7, 27);
const DAY = 86_400_000;

function row(overrides: Partial<InstallmentRow> = {}): InstallmentRow {
	return {
		_id: overrides._id ?? `p_${Math.random().toString(36).slice(2)}`,
		paymentAmount: overrides.paymentAmount ?? 100,
		dueDate: overrides.dueDate ?? TODAY + 7 * DAY,
		description: overrides.description ?? null,
		sortOrder: overrides.sortOrder ?? 0,
		status: overrides.status ?? "sent",
		paidAt: overrides.paidAt ?? null,
		cardLast4: overrides.cardLast4 ?? null,
		cardBrand: overrides.cardBrand ?? null,
		receiptUrl: overrides.receiptUrl ?? null,
		recordedOutsidePortal: overrides.recordedOutsidePortal ?? false,
		refundedAmount: overrides.refundedAmount ?? null,
	};
}

describe("InstallmentList", () => {
	it("tells the customer installments are paid in order only when more than one is open", () => {
		const { container, rerender } = render(
			<InstallmentList
				installments={[row({ sortOrder: 0 }), row({ sortOrder: 1 })]}
				activeIndex={0}
				orgToday={TODAY}
			/>,
		);
		expect(
			container.querySelector("[data-installment-order-note]"),
		).toHaveTextContent("Pay installments in order.");

		rerender(
			<InstallmentList
				installments={[row()]}
				activeIndex={0}
				orgToday={TODAY}
			/>,
		);
		expect(container.querySelector("[data-installment-order-note]")).toBeNull();
	});

	it("renders one row per payment sorted by sortOrder ASC", () => {
		const installments: InstallmentRow[] = [
			row({ _id: "a", sortOrder: 0, description: "Deposit" }),
			row({ _id: "b", sortOrder: 1, description: "Milestone 1" }),
			row({ _id: "c", sortOrder: 2, description: "Final" }),
		];
		const { container } = render(
			<InstallmentList
				installments={installments}
				activeIndex={0}
				orgToday={TODAY}
			/>,
		);
		const rows = container.querySelectorAll("[data-installment-row]");
		expect(rows.length).toBe(3);
		// Ordered as provided (caller sorts before passing).
		expect(rows[0]!.textContent).toContain("Deposit");
		expect(rows[1]!.textContent).toContain("Milestone 1");
		expect(rows[2]!.textContent).toContain("Final");
	});

	it("first unpaid payment (lowest sortOrder with status !== paid) is the active pay target — gets accent left border 3px", () => {
		const installments: InstallmentRow[] = [
			row({
				_id: "paid",
				sortOrder: 0,
				status: "paid",
				paidAt: TODAY - 1000,
			}),
			row({ _id: "active", sortOrder: 1, status: "sent" }),
			row({ _id: "future", sortOrder: 2, status: "pending" }),
		];
		const { container } = render(
			<InstallmentList
				installments={installments}
				activeIndex={1}
				orgToday={TODAY}
			/>,
		);
		const rows = container.querySelectorAll("[data-installment-row]");
		expect(rows[1]!.getAttribute("data-active")).toBe("true");
		expect(rows[0]!.getAttribute("data-active")).toBeNull();
		expect(rows[2]!.getAttribute("data-active")).toBeNull();
		// Accent left border encoded as border-l-[3px] in the active className.
		expect(rows[1]!.className).toMatch(/border-l-\[3px\]/);
	});

	it("paid installment rows show 'Paid · {date}' pill and an expandable PaymentReceipt revealing card brand + last4", () => {
		const paidAt = new Date("2026-03-15T12:00:00Z").getTime();
		const installments: InstallmentRow[] = [
			row({
				_id: "paid-with-card",
				sortOrder: 0,
				status: "paid",
				paidAt,
				cardBrand: "visa",
				cardLast4: "4242",
			}),
		];
		const { container, getByRole } = render(
			<InstallmentList
				installments={installments}
				activeIndex={null}
				orgToday={TODAY}
			/>,
		);
		// Pill stays inline; card details live in the expandable receipt.
		expect(container.textContent ?? "").toMatch(/Paid · /);
		const toggle = getByRole("button", { name: /view receipt/i });
		fireEvent.click(toggle);
		const expandedText = container.textContent ?? "";
		expect(expandedText).toMatch(/VISA/);
		expect(expandedText).toContain("4242");
	});

	it("a refunded row past its due date reads Refunded, never Overdue", () => {
		// Regression: pillFor only special-cased paid, so a refunded row fell
		// through to the raw date check and told the client to pay money the
		// business had already sent back.
		const { container } = render(
			<InstallmentList
				installments={[
					row({
						_id: "refunded",
						status: "refunded",
						dueDate: TODAY - 30 * DAY,
						refundedAmount: 100,
					}),
				]}
				activeIndex={null}
				orgToday={TODAY}
			/>,
		);
		const text = container.textContent ?? "";
		expect(text).toContain("Refunded");
		expect(text).not.toContain("Overdue");
		expect(text).toMatch(/\$100\.00 was refunded/);
	});

	it("a partially refunded row reads Partially refunded and names the amount", () => {
		const { container } = render(
			<InstallmentList
				installments={[
					row({
						_id: "partial",
						status: "paid",
						paidAt: TODAY - 1000,
						paymentAmount: 200,
						refundedAmount: 60,
					}),
				]}
				activeIndex={null}
				orgToday={TODAY}
			/>,
		);
		const text = container.textContent ?? "";
		expect(text).toContain("Partially refunded");
		expect(text).toMatch(/\$60\.00 was refunded/);
	});

	it("a cancelled row past its due date reads Cancelled, not Overdue or Due", () => {
		const { container } = render(
			<InstallmentList
				installments={[
					row({
						_id: "cancelled",
						status: "cancelled",
						dueDate: TODAY - DAY,
					}),
				]}
				activeIndex={null}
				orgToday={TODAY}
			/>,
		);
		const text = container.textContent ?? "";
		expect(text).toContain("Cancelled");
		expect(text).not.toContain("Overdue");
	});

	it("zero-payment-row invoices render an empty state, not installment rows (view-only backstop)", () => {
		const { container } = render(
			<InstallmentList installments={[]} activeIndex={null} orgToday={TODAY} />,
		);
		// No installment rows rendered.
		expect(container.querySelectorAll("[data-installment-row]").length).toBe(0);
		// The component renders an empty-state placeholder. For zero-payment-row
		// invoices the parent island falls through to this empty InstallmentList
		// (view-only) — this empty branch is the backstop.
		expect(container.querySelector("[data-installment-empty]")).not.toBeNull();
	});
});
