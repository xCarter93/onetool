import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { mintQboOperationId } from "./lib/quickbooksEnqueue";
import {
	buildQboCustomer,
	buildQboInvoice,
	buildQboPayment,
	buildQboRefundReceipt,
	deriveInvoiceAmounts,
	escapeQboQueryValue,
	toQboDate,
} from "./lib/quickbooksMappers";
import {
	addMemberToOrg,
	createPremiumTestIdentity,
	createTestClient,
	createTestClientProperty,
	createTestInvoice,
	createTestOrg,
	createTestProject,
} from "./test.helpers";
import { setupConvexTest } from "./test.setup";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// ============================================================================
// Mappers (pure)
// ============================================================================

function invoiceDoc(overrides: Partial<Doc<"invoices">> = {}): Doc<"invoices"> {
	return {
		_id: "inv1" as Id<"invoices">,
		_creationTime: 0,
		orgId: "org1" as Id<"organizations">,
		clientId: "cli1" as Id<"clients">,
		invoiceNumber: "INV-000123",
		status: "sent",
		subtotal: 100,
		total: 100,
		issuedDate: Date.UTC(2026, 0, 15),
		dueDate: Date.UTC(2026, 1, 15),
		...overrides,
	} as Doc<"invoices">;
}

function lineItem(
	description: string,
	quantity: number,
	unitPrice: number,
	total: number,
	sortOrder = 0,
): Doc<"invoiceLineItems"> {
	return {
		_id: `li${sortOrder}` as Id<"invoiceLineItems">,
		_creationTime: 0,
		invoiceId: "inv1" as Id<"invoices">,
		orgId: "org1" as Id<"organizations">,
		description,
		quantity,
		unitPrice,
		total,
		sortOrder,
	} as Doc<"invoiceLineItems">;
}

describe("QuickBooks mappers", () => {
	it("toQboDate renders yyyy-MM-dd in UTC", () => {
		expect(toQboDate(Date.UTC(2026, 0, 5))).toBe("2026-01-05");
		expect(toQboDate(Date.UTC(2026, 11, 31, 23, 59))).toBe("2026-12-31");
	});

	it("escapeQboQueryValue backslash-escapes quotes (QBO query syntax)", () => {
		expect(escapeQboQueryValue("O'Brien's Yard")).toBe("O\\'Brien\\'s Yard");
	});

	it("buildQboCustomer maps name, contact, and billing address", () => {
		const payload = buildQboCustomer({
			client: {
				companyName: "Acme Landscaping",
			} as Doc<"clients">,
			primaryContact: {
				firstName: "Dana",
				lastName: "Reed",
				email: "dana@acme.test",
				phone: "555-0100",
			} as Doc<"clientContacts">,
			billingAddress: {
				streetAddress: "1 Main St",
				city: "Austin",
				state: "TX",
				zipCode: "78701",
			} as Doc<"clientProperties">,
		});

		expect(payload).toMatchObject({
			DisplayName: "Acme Landscaping",
			GivenName: "Dana",
			FamilyName: "Reed",
			PrimaryEmailAddr: { Address: "dana@acme.test" },
			PrimaryPhone: { FreeFormNumber: "555-0100" },
			BillAddr: { Line1: "1 Main St", City: "Austin" },
		});
	});

	it("buildQboCustomer omits absent contact and address blocks", () => {
		const payload = buildQboCustomer({
			client: { companyName: "Solo Co" } as Doc<"clients">,
		});
		expect(payload.DisplayName).toBe("Solo Co");
		expect(payload.PrimaryEmailAddr).toBeUndefined();
		expect(payload.BillAddr).toBeUndefined();
	});

	it("deriveInvoiceAmounts treats a quote-mode percentage discount as a percent", () => {
		const lines = [lineItem("Work", 1, 200, 200)];
		const derived = deriveInvoiceAmounts(
			invoiceDoc({
				discountEnabled: true,
				discountAmount: 10, // 10 PERCENT, not $10
				discountType: "percentage",
				taxEnabled: true,
				taxRate: 10,
				subtotal: 200,
				total: 198,
			}),
			lines,
		);
		expect(derived).toEqual({
			subtotal: 200,
			discount: 20,
			tax: 18,
			total: 198,
		});
	});

	it("deriveInvoiceAmounts keeps legacy dollar discounts flat", () => {
		const derived = deriveInvoiceAmounts(
			invoiceDoc({ discountAmount: 25, taxAmount: 5, total: 80 }),
			[lineItem("Work", 1, 100, 100)],
		);
		expect(derived).toEqual({
			subtotal: 100,
			discount: 25,
			tax: 5,
			total: 80,
		});
	});

	it("buildQboInvoice emits a dollar discount line for a percentage discount", () => {
		const payload = buildQboInvoice({
			invoice: invoiceDoc({
				discountEnabled: true,
				discountAmount: 10,
				discountType: "percentage",
				subtotal: 200,
				total: 180,
			}),
			lineItems: [lineItem("Work", 1, 200, 200)],
			customerQboId: "7",
			defaultServiceItemQboId: "9",
		});

		const discountLine = payload.Line.find(
			(line) => line.DetailType === "DiscountLineDetail",
		);
		expect(discountLine).toMatchObject({
			Amount: 20,
			DiscountLineDetail: { PercentBased: false },
		});
		expect(payload.DocNumber).toBe("INV-000123");
		expect(payload.TxnDate).toBe("2026-01-15");
		expect(payload.DueDate).toBe("2026-02-15");
	});

	it("buildQboInvoice reconciles per-line rounding against the stored total", () => {
		// 3 x $0.333 rounds to $0.33 per line ($0.99), but the stored total is $1.00.
		const lines = [
			lineItem("A", 1, 0.333, 0.33, 0),
			lineItem("B", 1, 0.333, 0.33, 1),
			lineItem("C", 1, 0.333, 0.33, 2),
		];
		const payload = buildQboInvoice({
			invoice: invoiceDoc({ subtotal: 0.99, total: 1 }),
			lineItems: lines,
			customerQboId: "7",
			defaultServiceItemQboId: "9",
		});

		const amounts = payload.Line.map((line) => line.Amount);
		expect(amounts).toEqual([0.33, 0.33, 0.34]);
		expect(amounts.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);

		// The adjusted line drops Qty/UnitPrice so QBO cannot recompute it away.
		const last = payload.Line[2];
		if (last.DetailType !== "SalesItemLineDetail") throw new Error("bad line");
		expect(last.SalesItemLineDetail.Qty).toBeUndefined();
		expect(last.SalesItemLineDetail.UnitPrice).toBeUndefined();
		const first = payload.Line[0];
		if (first.DetailType !== "SalesItemLineDetail") throw new Error("bad line");
		expect(first.SalesItemLineDetail.Qty).toBe(1);
	});

	it("buildQboInvoice sends TxnTaxDetail only when tax is charged", () => {
		const withTax = buildQboInvoice({
			invoice: invoiceDoc({ taxAmount: 8.25, total: 108.25 }),
			lineItems: [lineItem("Work", 1, 100, 100)],
			customerQboId: "7",
			defaultServiceItemQboId: "9",
		});
		expect(withTax.TxnTaxDetail).toEqual({ TotalTax: 8.25 });

		const withoutTax = buildQboInvoice({
			invoice: invoiceDoc(),
			lineItems: [lineItem("Work", 1, 100, 100)],
			customerQboId: "7",
			defaultServiceItemQboId: "9",
		});
		expect(withoutTax.TxnTaxDetail).toBeUndefined();
	});

	it("buildQboInvoice marks every line NON without tax and TAX with it (AST treats an omitted code as TAX)", () => {
		const taxCodes = (payload: ReturnType<typeof buildQboInvoice>) =>
			payload.Line.flatMap((line) =>
				line.DetailType === "SalesItemLineDetail"
					? [line.SalesItemLineDetail.TaxCodeRef.value]
					: [],
			);

		const withoutTax = buildQboInvoice({
			invoice: invoiceDoc({ total: 150 }),
			lineItems: [
				lineItem("Work", 1, 100, 100),
				lineItem("Parts", 1, 50, 50, 1),
			],
			customerQboId: "7",
			defaultServiceItemQboId: "9",
		});
		expect(taxCodes(withoutTax)).toEqual(["NON", "NON"]);

		const withTax = buildQboInvoice({
			invoice: invoiceDoc({ taxAmount: 8.25, total: 108.25 }),
			lineItems: [lineItem("Work", 1, 100, 100)],
			customerQboId: "7",
			defaultServiceItemQboId: "9",
		});
		expect(taxCodes(withTax)).toEqual(["TAX"]);
	});

	it("buildQboInvoice sets ShipAddr from the job site, and omits it without one", () => {
		const jobSite = {
			_id: "prop1" as Id<"clientProperties">,
			_creationTime: 0,
			orgId: "org1" as Id<"organizations">,
			clientId: "cli1" as Id<"clients">,
			streetAddress: "77 Job Site Rd",
			city: "Round Rock",
			state: "TX",
			zipCode: "78664",
			isPrimary: false,
		} as Doc<"clientProperties">;

		const withShip = buildQboInvoice({
			invoice: invoiceDoc(),
			lineItems: [lineItem("Work", 1, 100, 100)],
			customerQboId: "7",
			defaultServiceItemQboId: "9",
			jobSite,
		});
		expect(withShip.ShipAddr).toEqual({
			Line1: "77 Job Site Rd",
			City: "Round Rock",
			CountrySubDivisionCode: "TX",
			PostalCode: "78664",
		});

		const withoutShip = buildQboInvoice({
			invoice: invoiceDoc(),
			lineItems: [lineItem("Work", 1, 100, 100)],
			customerQboId: "7",
			defaultServiceItemQboId: "9",
			jobSite: null,
		});
		expect(withoutShip.ShipAddr).toBeUndefined();
	});

	it("buildQboPayment links the payment to the invoice", () => {
		const payload = buildQboPayment({
			payment: {
				paymentAmount: 250.5,
				paidAt: Date.UTC(2026, 2, 3),
			} as Doc<"payments">,
			customerQboId: "7",
			invoiceQboId: "42",
			depositAccountQboId: "88",
		});
		expect(payload).toEqual({
			CustomerRef: { value: "7" },
			TotalAmt: 250.5,
			TxnDate: "2026-03-03",
			DepositToAccountRef: { value: "88" },
			Line: [
				{
					Amount: 250.5,
					LinkedTxn: [{ TxnId: "42", TxnType: "Invoice" }],
				},
			],
		});
	});

	it("buildQboRefundReceipt posts one non-taxable service line for the refund", () => {
		const payload = buildQboRefundReceipt({
			refund: {
				refundId: "re_abc",
				amount: 40,
				createdAt: Date.UTC(2026, 2, 4),
			} as Doc<"stripeRefunds">,
			customerQboId: "7",
			depositAccountQboId: "88",
			serviceItemQboId: "9",
			invoiceNumber: "INV-12",
		});
		expect(payload).toEqual({
			CustomerRef: { value: "7" },
			DepositToAccountRef: { value: "88" },
			TxnDate: "2026-03-04",
			TotalAmt: 40,
			PrivateNote: "Stripe refund re_abc of the payment on invoice INV-12",
			Line: [
				{
					DetailType: "SalesItemLineDetail",
					Amount: 40,
					Description: "Refund on invoice INV-12",
					LineNum: 1,
					SalesItemLineDetail: {
						ItemRef: { value: "9" },
						Qty: 1,
						UnitPrice: 40,
						TaxCodeRef: { value: "NON" },
					},
				},
			],
		});
	});
});

// ============================================================================
// Convex-backed behavior
// ============================================================================

describe("QuickBooks sync engine", () => {
	let t: ReturnType<typeof setupConvexTest>;

	beforeEach(() => {
		t = setupConvexTest();
		// Fake timers keep scheduled processOrgJobs kicks from firing on their
		// own; every worker run in this file is invoked explicitly.
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	async function setupOrg(suffix: string) {
		const org = await t.run(async (ctx) =>
			createTestOrg(ctx, {
				clerkUserId: `qbo_user_${suffix}`,
				clerkOrgId: `qbo_org_${suffix}`,
			}),
		);
		const asOwner = t.withIdentity(
			createPremiumTestIdentity(org.clerkUserId, org.clerkOrgId),
		);
		return { org, asOwner };
	}

	async function connect(
		orgId: Id<"organizations">,
		overrides: Partial<Doc<"quickbooksConnections">> = {},
	) {
		await t.run(async (ctx) => {
			const existing = await ctx.db
				.query("quickbooksConnections")
				.withIndex("by_org", (q) => q.eq("orgId", orgId))
				.first();
			if (existing) {
				await ctx.db.patch(existing._id, overrides);
				return;
			}
			const organization = await ctx.db.get(orgId);
			await ctx.db.insert("quickbooksConnections", {
				orgId,
				realmId: `realm_${orgId}`,
				environment: "sandbox",
				accessToken: "access_live",
				accessTokenExpiresAt: Date.now() + 10 * HOUR,
				refreshToken: "refresh_live",
				refreshTokenExpiresAt: Date.now() + 90 * DAY,
				status: "connected",
				connectedByUserId: organization!.ownerUserId,
				syncInvoicesOn: "sent",
				syncPayments: true,
				autoDisambiguateNames: true,
				...overrides,
			});
		});
	}

	async function jobsFor(orgId: Id<"organizations">) {
		return await t.run(async (ctx) =>
			ctx.db
				.query("quickbooksSyncJobs")
				.withIndex("by_org_status", (q) => q.eq("orgId", orgId))
				.collect(),
		);
	}

	async function clearJobsOfType(
		orgId: Id<"organizations">,
		entityType: "client" | "invoice" | "payment" | "sku" | "all",
	) {
		await t.run(async (ctx) => {
			const all = await ctx.db
				.query("quickbooksSyncJobs")
				.withIndex("by_org_status", (q) => q.eq("orgId", orgId))
				.collect();
			for (const job of all) {
				if (entityType === "all" || job.entityType === entityType) {
					await ctx.db.delete(job._id);
				}
			}
		});
	}

	async function createInvoice(
		asOwner: ReturnType<typeof t.withIdentity>,
		clientId: Id<"clients">,
		status: "draft" | "sent" = "draft",
	) {
		const now = Date.now();
		return await asOwner.mutation(api.invoices.create, {
			clientId,
			invoiceNumber: `INV-${Math.floor(Math.random() * 1_000_000)}`,
			status,
			subtotal: 100,
			total: 100,
			issuedDate: now,
			dueDate: now + 30 * DAY,
		});
	}

	// ------------------------------------------------------------------
	// Enqueue hook
	// ------------------------------------------------------------------

	describe("maybeEnqueueQboSync", () => {
		it("is a no-op when the org has no connection", async () => {
			const { org, asOwner } = await setupOrg("enq_none");
			await asOwner.mutation(api.clients.create, {
				companyName: "No Sync Co",
				status: "active",
			});
			expect(await jobsFor(org.orgId)).toHaveLength(0);
		});

		it("is a no-op when the connection is disconnected", async () => {
			const { org, asOwner } = await setupOrg("enq_dead");
			await connect(org.orgId, { status: "disconnected" });
			await asOwner.mutation(api.clients.create, {
				companyName: "Paused Co",
				status: "active",
			});
			expect(await jobsFor(org.orgId)).toHaveLength(0);
		});

		it("still queues while the connection needs reauth (drains on reconnect)", async () => {
			const { org, asOwner } = await setupOrg("enq_reauth");
			await connect(org.orgId, { status: "needs_reauth" });
			await asOwner.mutation(api.clients.create, {
				companyName: "Paused Co",
				status: "active",
			});
			const jobs = await jobsFor(org.orgId);
			expect(jobs).toHaveLength(1);
			expect(jobs[0]).toMatchObject({
				entityType: "client",
				status: "pending",
			});
		});

		it("enqueues a void job when a linked invoice is cancelled", async () => {
			const { org, asOwner } = await setupOrg("enq_cancel");
			await connect(org.orgId, { defaultServiceItemQboId: "9" });
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "sent");
			await t.mutation(internal.quickbooks.upsertEntityLink, {
				orgId: org.orgId,
				entityType: "invoice",
				localId: invoiceId,
				qboId: "202",
				qboSyncToken: "0",
			});
			await clearJobsOfType(org.orgId, "all");

			await asOwner.mutation(api.invoices.update, {
				id: invoiceId,
				status: "cancelled",
			});

			const invoiceJobs = (await jobsFor(org.orgId)).filter(
				(j) => j.entityType === "invoice",
			);
			expect(invoiceJobs).toHaveLength(1);
			expect(invoiceJobs[0]).toMatchObject({
				operation: "void",
				status: "pending",
				dedupeKey: `invoice:${invoiceId}`,
			});
		});

		it("supersedes a pending upsert with the void, and back again", async () => {
			const { org, asOwner } = await setupOrg("enq_supersede");
			await connect(org.orgId, { defaultServiceItemQboId: "9" });
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "sent");
			await t.mutation(internal.quickbooks.upsertEntityLink, {
				orgId: org.orgId,
				entityType: "invoice",
				localId: invoiceId,
				qboId: "202",
				qboSyncToken: "0",
			});
			await clearJobsOfType(org.orgId, "client");

			// The pending upsert from the create/link stays a single row.
			await asOwner.mutation(api.invoices.update, {
				id: invoiceId,
				status: "cancelled",
			});
			let invoiceJobs = (await jobsFor(org.orgId)).filter(
				(j) => j.entityType === "invoice",
			);
			expect(invoiceJobs).toHaveLength(1);
			expect(invoiceJobs[0].operation).toBe("void");

			// Reactivating must flip it back, or the worker would void a live invoice.
			await asOwner.mutation(api.invoices.update, {
				id: invoiceId,
				status: "sent",
			});
			invoiceJobs = (await jobsFor(org.orgId)).filter(
				(j) => j.entityType === "invoice",
			);
			expect(invoiceJobs).toHaveLength(1);
			expect(invoiceJobs[0].operation).toBe("upsert");
		});

		it("re-enqueues a linked invoice when one of its line items is edited", async () => {
			const { org, asOwner } = await setupOrg("enq_line_edit");
			await connect(org.orgId, { defaultServiceItemQboId: "9" });
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "sent");
			await t.mutation(internal.quickbooks.upsertEntityLink, {
				orgId: org.orgId,
				entityType: "invoice",
				localId: invoiceId,
				qboId: "303",
				qboSyncToken: "0",
			});
			const lineId = await asOwner.mutation(api.invoiceLineItems.create, {
				invoiceId,
				description: "Mowing visit",
				quantity: 1,
				unitPrice: 100,
				sortOrder: 0,
			});
			await clearJobsOfType(org.orgId, "all");

			await asOwner.mutation(api.invoiceLineItems.update, {
				id: lineId,
				unitPrice: 150,
			});

			const invoiceJobs = (await jobsFor(org.orgId)).filter(
				(j) => j.entityType === "invoice",
			);
			expect(invoiceJobs).toHaveLength(1);
			expect(invoiceJobs[0]).toMatchObject({
				operation: "upsert",
				status: "pending",
				dedupeKey: `invoice:${invoiceId}`,
			});
		});

		it("enqueues nothing when an unlinked invoice is cancelled", async () => {
			const { org, asOwner } = await setupOrg("enq_cancel_unlinked");
			await connect(org.orgId, { defaultServiceItemQboId: "9" });
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "sent");
			await clearJobsOfType(org.orgId, "all");

			await asOwner.mutation(api.invoices.update, {
				id: invoiceId,
				status: "cancelled",
			});

			expect(
				(await jobsFor(org.orgId)).filter((j) => j.entityType === "invoice"),
			).toHaveLength(0);
		});

		it("ignores a queued create when an unlinked invoice is cancelled", async () => {
			const { org, asOwner } = await setupOrg("enq_cancel_queued");
			await connect(org.orgId, { defaultServiceItemQboId: "9" });
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "sent");

			await asOwner.mutation(api.invoices.update, {
				id: invoiceId,
				status: "cancelled",
			});

			const invoiceJobs = (await jobsFor(org.orgId)).filter(
				(j) => j.entityType === "invoice",
			);
			expect(invoiceJobs).toHaveLength(1);
			expect(invoiceJobs[0]).toMatchObject({
				operation: "upsert",
				status: "ignored",
			});
		});

		it("queues a void behind an in-flight create when an unlinked invoice is cancelled", async () => {
			const { org, asOwner } = await setupOrg("enq_cancel_inflight");
			await connect(org.orgId, { defaultServiceItemQboId: "9" });
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "sent");
			const [createJob] = (await jobsFor(org.orgId)).filter(
				(j) => j.entityType === "invoice",
			);
			await t.run(async (ctx) => {
				await ctx.db.patch(createJob._id, {
					status: "processing",
					claimedAt: Date.now(),
				});
			});

			await asOwner.mutation(api.invoices.update, {
				id: invoiceId,
				status: "cancelled",
			});

			const invoiceJobs = (await jobsFor(org.orgId)).filter(
				(j) => j.entityType === "invoice",
			);
			expect(invoiceJobs.map((j) => [j.operation, j.status])).toEqual(
				expect.arrayContaining([
					["upsert", "processing"],
					["void", "pending"],
				]),
			);
		});

		it("enqueues a client job on create, even with setup incomplete", async () => {
			const { org, asOwner } = await setupOrg("enq_client");
			await connect(org.orgId);
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});

			const jobs = await jobsFor(org.orgId);
			expect(jobs).toHaveLength(1);
			expect(jobs[0]).toMatchObject({
				entityType: "client",
				localId: clientId,
				operation: "upsert",
				status: "pending",
				attempts: 0,
				dedupeKey: `client:${clientId}`,
			});
		});

		it("collapses duplicate pending jobs on dedupeKey", async () => {
			const { org, asOwner } = await setupOrg("enq_dedupe");
			await connect(org.orgId);
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			await asOwner.mutation(api.clients.update, {
				id: clientId,
				companyName: "Acme Renamed",
			});
			await asOwner.mutation(api.clients.update, {
				id: clientId,
				notes: "again",
			});

			const jobs = await jobsFor(org.orgId);
			expect(jobs.filter((j) => j.entityType === "client")).toHaveLength(1);
		});

		it("skips draft invoices when syncInvoicesOn is 'sent'", async () => {
			const { org, asOwner } = await setupOrg("enq_draft_sent");
			await connect(org.orgId);
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			await createInvoice(asOwner, clientId, "draft");

			const jobs = await jobsFor(org.orgId);
			expect(jobs.filter((j) => j.entityType === "invoice")).toHaveLength(0);
		});

		it("enqueues draft invoices when syncInvoicesOn is 'created'", async () => {
			const { org, asOwner } = await setupOrg("enq_draft_created");
			await connect(org.orgId, { syncInvoicesOn: "created" });
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "draft");

			const jobs = await jobsFor(org.orgId);
			expect(jobs.find((j) => j.entityType === "invoice")?.localId).toBe(
				invoiceId,
			);
		});

		it("enqueues on the draft to sent transition", async () => {
			const { org, asOwner } = await setupOrg("enq_sent");
			await connect(org.orgId);
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "draft");
			expect(
				(await jobsFor(org.orgId)).filter((j) => j.entityType === "invoice"),
			).toHaveLength(0);

			await asOwner.mutation(api.invoices.update, {
				id: invoiceId,
				status: "sent",
			});

			const jobs = await jobsFor(org.orgId);
			expect(jobs.find((j) => j.entityType === "invoice")?.localId).toBe(
				invoiceId,
			);
		});

		it("enqueues invoice and payment jobs when an invoice is marked paid", async () => {
			const { org, asOwner } = await setupOrg("enq_paid");
			await connect(org.orgId);
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "sent");
			// Every invoice is created with a "Full Payment" row; appending a second
			// would over-schedule it past the total.
			const [payment] = await asOwner.query(api.payments.listByInvoice, {
				invoiceId,
			});
			const paymentId = payment!._id;

			await asOwner.mutation(api.invoices.markPaid, { id: invoiceId });

			const jobs = await jobsFor(org.orgId);
			expect(jobs.find((j) => j.entityType === "invoice")?.localId).toBe(
				invoiceId,
			);
			expect(jobs.find((j) => j.entityType === "payment")?.localId).toBe(
				paymentId,
			);
		});

		it("skips payment jobs when syncPayments is off", async () => {
			const { org, asOwner } = await setupOrg("enq_nopay");
			await connect(org.orgId, { syncPayments: false });
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "sent");

			await asOwner.mutation(api.invoices.markPaid, { id: invoiceId });

			const jobs = await jobsFor(org.orgId);
			expect(jobs.filter((j) => j.entityType === "payment")).toHaveLength(0);
			expect(jobs.filter((j) => j.entityType === "invoice")).toHaveLength(1);
		});
	});

	// ------------------------------------------------------------------
	// Job state machine
	// ------------------------------------------------------------------

	describe("job state machine", () => {
		async function seedJob(
			orgId: Id<"organizations">,
			overrides: Partial<Doc<"quickbooksSyncJobs">> = {},
		): Promise<Id<"quickbooksSyncJobs">> {
			return await t.run(async (ctx) =>
				ctx.db.insert("quickbooksSyncJobs", {
					orgId,
					entityType: "client",
					localId: "local_1",
					operation: "upsert",
					status: "pending",
					attempts: 0,
					runAfter: Date.now(),
					dedupeKey: "client:local_1",
					...overrides,
				}),
			);
		}

		it("claimDueJobs flips due jobs to processing and skips future ones", async () => {
			const { org } = await setupOrg("claim");
			const dueId = await seedJob(org.orgId);
			const futureId = await seedJob(org.orgId, {
				localId: "local_2",
				dedupeKey: "client:local_2",
				runAfter: Date.now() + HOUR,
			});

			const claimed = await t.mutation(internal.quickbooks.claimDueJobs, {
				orgId: org.orgId,
				limit: 10,
			});

			expect(claimed.map((job) => job._id)).toEqual([dueId]);
			const after = await t.run(async (ctx) => ({
				due: await ctx.db.get(dueId),
				future: await ctx.db.get(futureId),
			}));
			expect(after.due?.status).toBe("processing");
			expect(after.due?.claimedAt).toBeGreaterThan(0);
			expect(after.future?.status).toBe("pending");
		});

		it("claimDueJobs is exclusive: a second pass claims nothing", async () => {
			const { org } = await setupOrg("claim_twice");
			await seedJob(org.orgId);

			const first = await t.mutation(internal.quickbooks.claimDueJobs, {
				orgId: org.orgId,
				limit: 10,
			});
			const second = await t.mutation(internal.quickbooks.claimDueJobs, {
				orgId: org.orgId,
				limit: 10,
			});
			expect(first).toHaveLength(1);
			expect(second).toHaveLength(0);
		});

		it("markJobFailed retries with backoff, then parks terminally", async () => {
			const { org } = await setupOrg("fail");
			const jobId = await seedJob(org.orgId, { status: "processing" });
			const runAfter = Date.now() + 60_000;

			await t.mutation(internal.quickbooks.markJobFailed, {
				jobId,
				terminal: false,
				runAfter,
				lastError: "Rate limited",
				lastErrorCode: "429",
			});
			let job = await t.run(async (ctx) => ctx.db.get(jobId));
			expect(job).toMatchObject({
				status: "pending",
				attempts: 1,
				runAfter,
				lastErrorCode: "429",
			});
			expect(job?.failedAt).toBeUndefined();

			// The worker re-claims before each attempt; markJobFailed only lands
			// on a processing job (the ignored/released fence).
			await t.run(async (ctx) =>
				ctx.db.patch(jobId, { status: "processing", claimedAt: Date.now() }),
			);
			await t.mutation(internal.quickbooks.markJobFailed, {
				jobId,
				terminal: true,
				lastError: "Closed accounting period",
				lastErrorCode: "6000",
			});
			job = await t.run(async (ctx) => ctx.db.get(jobId));
			expect(job).toMatchObject({ status: "failed", attempts: 2 });
			expect(job?.failedAt).toBeGreaterThan(0);
		});

		it("markJobFailed re-mints the requestid only when QBO rejected the record", async () => {
			const { org } = await setupOrg("requestid");
			const rejectedId = await seedJob(org.orgId, {
				status: "processing",
				operationId: "op_rejected",
			});
			const exhaustedId = await seedJob(org.orgId, {
				status: "processing",
				localId: "local_2",
				dedupeKey: "client:local_2",
				operationId: "op_exhausted",
			});

			await t.mutation(internal.quickbooks.markJobFailed, {
				jobId: rejectedId,
				terminal: true,
				rejected: true,
				lastError: "QuickBooks rejected the record.",
			});
			// A lost response must replay the original requestid, not duplicate.
			await t.mutation(internal.quickbooks.markJobFailed, {
				jobId: exhaustedId,
				terminal: true,
				lastError: "Network error",
			});

			const jobs = await t.run(async (ctx) => ({
				rejected: await ctx.db.get(rejectedId),
				exhausted: await ctx.db.get(exhaustedId),
			}));
			expect(jobs.rejected?.operationId).toBeDefined();
			expect(jobs.rejected?.operationId).not.toBe("op_rejected");
			expect(jobs.exhausted?.operationId).toBe("op_exhausted");
		});

		it("terminal failures alert admins once per streak", async () => {
			const { org } = await setupOrg("notify");
			const jobA = await seedJob(org.orgId, { status: "processing" });
			const jobB = await seedJob(org.orgId, {
				status: "processing",
				localId: "local_2",
				dedupeKey: "client:local_2",
			});
			const alerts = async () =>
				await t.run(async (ctx) =>
					(await ctx.db.query("notifications").collect()).filter(
						(n) =>
							n.orgId === org.orgId &&
							n.notificationType === "quickbooks_sync_failed",
					),
				);

			// First terminal failure of the streak: one alert.
			await t.mutation(internal.quickbooks.markJobFailed, {
				jobId: jobA,
				terminal: true,
				lastError: "Closed accounting period",
			});
			const first = await alerts();
			expect(first).toHaveLength(1);
			expect(first[0]?.actionUrl).toBe(
				"/organization/profile?tab=integrations",
			);

			// Second failure while the first is still unresolved: no new alert.
			await t.mutation(internal.quickbooks.markJobFailed, {
				jobId: jobB,
				terminal: true,
				lastError: "Closed accounting period",
			});
			expect(await alerts()).toHaveLength(1);

			// Streak cleared but the alert is still unread: a new failure is
			// debounced by the unread alert rather than stacking another.
			await t.run(async (ctx) => {
				await ctx.db.patch(jobA, { status: "ignored" });
				await ctx.db.patch(jobB, { status: "processing" });
			});
			await t.mutation(internal.quickbooks.markJobFailed, {
				jobId: jobB,
				terminal: true,
				lastError: "Closed accounting period",
			});
			expect(await alerts()).toHaveLength(1);

			// Streak cleared AND the alert read: the next failure alerts again.
			// (Query through ctx here: alerts() opens its own t.run, and a nested
			// t.run deadlocks convex-test.)
			await t.run(async (ctx) => {
				const existing = (await ctx.db.query("notifications").collect()).filter(
					(n) => n.notificationType === "quickbooks_sync_failed",
				);
				await ctx.db.patch(jobB, { status: "processing" });
				for (const n of existing) {
					await ctx.db.patch(n._id, { isRead: true });
				}
			});
			await t.mutation(internal.quickbooks.markJobFailed, {
				jobId: jobB,
				terminal: true,
				lastError: "Closed accounting period",
			});
			expect(await alerts()).toHaveLength(2);
		});

		it("releaseJob returns a claimed job without burning an attempt", async () => {
			const { org } = await setupOrg("release");
			const jobId = await seedJob(org.orgId, {
				status: "processing",
				attempts: 2,
				claimedAt: Date.now(),
			});
			const later = Date.now() + 15 * 60_000;

			await t.mutation(internal.quickbooks.releaseJob, {
				jobId,
				runAfter: later,
			});

			const job = await t.run(async (ctx) => ctx.db.get(jobId));
			expect(job).toMatchObject({
				status: "pending",
				attempts: 2,
				runAfter: later,
			});
			expect(job?.claimedAt).toBeUndefined();
		});

		it("reclaimStuckJobs rescues jobs abandoned in processing", async () => {
			const { org } = await setupOrg("reclaim");
			const staleId = await seedJob(org.orgId, {
				status: "processing",
				claimedAt: Date.now() - 30 * 60_000,
			});
			const freshId = await seedJob(org.orgId, {
				localId: "local_2",
				dedupeKey: "client:local_2",
				status: "processing",
				claimedAt: Date.now(),
			});

			const result = await t.mutation(internal.quickbooks.reclaimStuckJobs, {
				staleBeforeMs: Date.now() - 10 * 60_000,
			});

			expect(result.reclaimed).toBe(1);
			const after = await t.run(async (ctx) => ({
				stale: await ctx.db.get(staleId),
				fresh: await ctx.db.get(freshId),
			}));
			expect(after.stale?.status).toBe("pending");
			expect(after.fresh?.status).toBe("processing");
		});

		it("upsertEntityLink inserts then updates in place", async () => {
			const { org } = await setupOrg("link");
			await t.mutation(internal.quickbooks.upsertEntityLink, {
				orgId: org.orgId,
				entityType: "client",
				localId: "local_1",
				qboId: "42",
				qboSyncToken: "0",
				syncWarning: "something",
			});
			await t.mutation(internal.quickbooks.upsertEntityLink, {
				orgId: org.orgId,
				entityType: "client",
				localId: "local_1",
				qboId: "42",
				qboSyncToken: "1",
			});

			const links = await t.run(async (ctx) =>
				ctx.db
					.query("quickbooksEntityLinks")
					.withIndex("by_org_entity", (q) =>
						q
							.eq("orgId", org.orgId)
							.eq("entityType", "client")
							.eq("localId", "local_1"),
					)
					.collect(),
			);
			expect(links).toHaveLength(1);
			expect(links[0].qboSyncToken).toBe("1");
			expect(links[0].syncWarning).toBeUndefined();
		});
	});

	// ------------------------------------------------------------------
	// Public surface
	// ------------------------------------------------------------------

	describe("public surface", () => {
		it("getSyncStatus returns the link with its warning, empty when unconnected", async () => {
			const { org, asOwner } = await setupOrg("get_link");
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			await t.mutation(internal.quickbooks.upsertEntityLink, {
				orgId: org.orgId,
				entityType: "client",
				localId: clientId,
				qboId: "42",
				qboSyncToken: "3",
				syncWarning: "QuickBooks adjusted the tax.",
			});

			// No connection yet.
			expect(
				await asOwner.query(api.quickbooks.getSyncStatus, {
					entityType: "client",
					localId: clientId,
				}),
			).toEqual({ link: null, failed: null });

			await connect(org.orgId);
			const status = await asOwner.query(api.quickbooks.getSyncStatus, {
				entityType: "client",
				localId: clientId,
			});
			expect(status.failed).toBeNull();
			expect(status.link).toMatchObject({
				qboId: "42",
				syncWarning: "QuickBooks adjusted the tax.",
			});
			expect(status.link?.lastSyncedAt).toBeGreaterThan(0);
		});

		it("getSyncStatus surfaces the record's own failed job", async () => {
			const { org, asOwner } = await setupOrg("get_status_failed");
			await connect(org.orgId);
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			await t.run(async (ctx) => {
				await ctx.db.insert("quickbooksSyncJobs", {
					orgId: org.orgId,
					entityType: "client",
					localId: clientId,
					operation: "upsert",
					status: "failed",
					attempts: 5,
					runAfter: Date.now(),
					failedAt: Date.now(),
					lastError: "QuickBooks rejected the record.",
					dedupeKey: `client:${clientId}`,
				});
				// Another record's failure must not leak onto this one.
				await ctx.db.insert("quickbooksSyncJobs", {
					orgId: org.orgId,
					entityType: "invoice",
					localId: "other",
					operation: "upsert",
					status: "failed",
					attempts: 5,
					runAfter: Date.now(),
					failedAt: Date.now(),
					lastError: "not mine",
					dedupeKey: "invoice:other",
				});
			});

			const status = await asOwner.query(api.quickbooks.getSyncStatus, {
				entityType: "client",
				localId: clientId,
			});
			expect(status).toEqual({
				link: null,
				failed: { lastError: "QuickBooks rejected the record." },
			});
		});

		it("listSyncErrors labels rows and tolerates deleted entities", async () => {
			const { org, asOwner } = await setupOrg("errors");
			await connect(org.orgId);
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			await t.run(async (ctx) => {
				await ctx.db.insert("quickbooksSyncJobs", {
					orgId: org.orgId,
					entityType: "client",
					localId: clientId,
					operation: "upsert",
					status: "failed",
					attempts: 5,
					runAfter: Date.now(),
					failedAt: Date.now(),
					lastError: "QuickBooks rejected the record.",
					lastErrorCode: "6240",
					dedupeKey: `client:${clientId}`,
				});
				await ctx.db.insert("quickbooksSyncJobs", {
					orgId: org.orgId,
					entityType: "invoice",
					localId: "not_a_real_id",
					operation: "upsert",
					status: "failed",
					attempts: 5,
					runAfter: Date.now(),
					failedAt: Date.now(),
					lastError: "gone",
					dedupeKey: "invoice:not_a_real_id",
				});
			});

			const errors = await asOwner.query(api.quickbooks.listSyncErrors, {});
			expect(errors).toHaveLength(2);
			const labels = errors.map((e) => e.entityLabel).sort();
			expect(labels).toEqual(["Acme Co", "Deleted invoice"]);
			expect(errors.find((e) => e.entityType === "client")?.lastErrorCode).toBe(
				"6240",
			);
		});

		it("retryJob resets a failed job and kicks the worker", async () => {
			const { org, asOwner } = await setupOrg("retry");
			await connect(org.orgId);
			const jobId = await t.run(async (ctx) =>
				ctx.db.insert("quickbooksSyncJobs", {
					orgId: org.orgId,
					entityType: "client",
					localId: "local_1",
					operation: "upsert",
					status: "failed",
					attempts: 5,
					runAfter: Date.now(),
					failedAt: Date.now(),
					lastError: "boom",
					dedupeKey: "client:local_1",
				}),
			);

			await asOwner.mutation(api.quickbooks.retryJob, { jobId });

			const job = await t.run(async (ctx) => ctx.db.get(jobId));
			expect(job).toMatchObject({ status: "pending", attempts: 0 });
			expect(job?.failedAt).toBeUndefined();
		});

		it("ignoreJob dismisses a failed job", async () => {
			const { org, asOwner } = await setupOrg("ignore");
			await connect(org.orgId);
			const jobId = await t.run(async (ctx) =>
				ctx.db.insert("quickbooksSyncJobs", {
					orgId: org.orgId,
					entityType: "client",
					localId: "local_1",
					operation: "upsert",
					status: "failed",
					attempts: 5,
					runAfter: Date.now(),
					dedupeKey: "client:local_1",
				}),
			);

			await asOwner.mutation(api.quickbooks.ignoreJob, { jobId });

			expect((await t.run(async (ctx) => ctx.db.get(jobId)))?.status).toBe(
				"ignored",
			);
			expect(await asOwner.query(api.quickbooks.listSyncErrors, {})).toEqual(
				[],
			);
		});

		it("retryAllFailed re-queues every failed job", async () => {
			const { org, asOwner } = await setupOrg("retry_all");
			await connect(org.orgId);
			await t.run(async (ctx) => {
				for (const suffix of ["a", "b"]) {
					await ctx.db.insert("quickbooksSyncJobs", {
						orgId: org.orgId,
						entityType: "client",
						localId: `local_${suffix}`,
						operation: "upsert",
						status: "failed",
						attempts: 5,
						runAfter: Date.now(),
						dedupeKey: `client:local_${suffix}`,
					});
				}
			});

			const result = await asOwner.mutation(api.quickbooks.retryAllFailed, {});
			expect(result.retried).toBe(2);
			const jobs = await jobsFor(org.orgId);
			expect(jobs.every((job) => job.status === "pending")).toBe(true);
		});

		it("denies the error center to a non-premium caller", async () => {
			const { org } = await setupOrg("no_premium");
			await connect(org.orgId);
			const asFree = t.withIdentity({
				subject: org.clerkUserId,
				activeOrgId: org.clerkOrgId,
			});
			expect(await asFree.query(api.quickbooks.listSyncErrors, {})).toEqual([]);
			expect(
				await asFree.query(api.quickbooks.getSyncStatus, {
					entityType: "client",
					localId: "local_1",
				}),
			).toEqual({ link: null, failed: null });
		});
	});

	// ------------------------------------------------------------------
	// Worker
	// ------------------------------------------------------------------

	describe("processOrgJobs", () => {
		type FetchCall = { url: string; body: unknown };

		/** Mock fetch with a URL-matched responder; records every call. */
		function stubQbo(
			respond: (
				url: string,
				body: unknown,
			) => { status?: number; payload: unknown },
		): FetchCall[] {
			const calls: FetchCall[] = [];
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					const body = init?.body ? JSON.parse(init.body as string) : undefined;
					calls.push({ url: String(url), body });
					const { status = 200, payload } = respond(String(url), body);
					return {
						ok: status >= 200 && status < 300,
						status,
						headers: { get: () => "tid_test" },
						json: async () => payload,
						text: async () => JSON.stringify(payload),
					} as unknown as Response;
				}),
			);
			return calls;
		}

		async function seedJobFor(
			orgId: Id<"organizations">,
			localId: string,
			entityType: "client" | "invoice" | "payment" | "sku" = "client",
		) {
			return await t.run(async (ctx) =>
				ctx.db.insert("quickbooksSyncJobs", {
					orgId,
					entityType,
					localId,
					operation: "upsert",
					status: "pending",
					attempts: 0,
					runAfter: Date.now(),
					dedupeKey: `${entityType}:${localId}`,
					operationId: mintQboOperationId(),
				}),
			);
		}

		async function linkFor(
			orgId: Id<"organizations">,
			entityType: "client" | "invoice" | "payment" | "sku" | "refund",
			localId: string,
		) {
			return await t.run(async (ctx) =>
				ctx.db
					.query("quickbooksEntityLinks")
					.withIndex("by_org_entity", (q) =>
						q
							.eq("orgId", orgId)
							.eq("entityType", entityType)
							.eq("localId", localId),
					)
					.first(),
			);
		}

		it("creates a Customer and links it", async () => {
			const { org, asOwner } = await setupOrg("w_client");
			await connect(org.orgId);
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const seeded = await jobsFor(org.orgId);

			const calls = stubQbo(() => ({
				payload: { Customer: { Id: "101", SyncToken: "0" } },
			}));

			const result = await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			expect(result.processed).toBe(1);
			expect(calls[0].url).toContain("/customer");
			expect(calls[0].body).toMatchObject({ DisplayName: "Acme Co" });

			const job = await t.run(async (ctx) => ctx.db.get(seeded[0]._id));
			expect(job?.status).toBe("succeeded");
			const link = await linkFor(org.orgId, "client", clientId);
			expect(link).toMatchObject({ qboId: "101", qboSyncToken: "0" });
		});

		it("auto-links on a 6240 duplicate name when QBO already has the Customer", async () => {
			const { org, asOwner } = await setupOrg("w_dup");
			await connect(org.orgId);
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});

			stubQbo((url) => {
				if (url.includes("/query")) {
					return {
						payload: {
							QueryResponse: {
								Customer: [
									{ Id: "555", SyncToken: "2", DisplayName: "Acme Co" },
								],
							},
						},
					};
				}
				return {
					status: 400,
					payload: {
						Fault: {
							type: "ValidationFault",
							Error: [{ code: "6240", Message: "Duplicate Name Exists Error" }],
						},
					},
				};
			});

			const result = await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			expect(result.processed).toBe(1);
			const link = await linkFor(org.orgId, "client", clientId);
			expect(link).toMatchObject({ qboId: "555", qboSyncToken: "2" });
		});

		it("fails a 6240 terminally when disambiguation is off and no match exists", async () => {
			const { org, asOwner } = await setupOrg("w_dup_off");
			await connect(org.orgId, { autoDisambiguateNames: false });
			await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});

			stubQbo((url) => {
				if (url.includes("/query")) {
					return { payload: { QueryResponse: {} } };
				}
				return {
					status: 400,
					payload: {
						Fault: {
							type: "ValidationFault",
							Error: [{ code: "6240", Message: "Duplicate Name Exists Error" }],
						},
					},
				};
			});

			await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			const jobs = await jobsFor(org.orgId);
			expect(jobs[0].status).toBe("failed");
			expect(jobs[0].lastError).toContain("Acme Co");
		});

		it("syncs the Customer before the Invoice in one job", async () => {
			const { org, asOwner } = await setupOrg("w_dep");
			await connect(org.orgId, { defaultServiceItemQboId: "9" });
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "sent");
			await clearJobsOfType(org.orgId, "client");

			const calls = stubQbo((url) => {
				if (url.includes("/customer")) {
					return { payload: { Customer: { Id: "101", SyncToken: "0" } } };
				}
				return { payload: { Invoice: { Id: "202", SyncToken: "0" } } };
			});

			const result = await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			expect(result.processed).toBe(1);
			expect(calls[0].url).toContain("/customer");
			expect(calls[1].url).toContain("/invoice");
			expect((await linkFor(org.orgId, "invoice", invoiceId))?.qboId).toBe(
				"202",
			);
		});

		it("sparse-updates already-linked entities via lowercase endpoints", async () => {
			const { org, asOwner } = await setupOrg("w_upd");
			await connect(org.orgId, { defaultServiceItemQboId: "9" });
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "sent");
			await clearJobsOfType(org.orgId, "client");
			await t.run(async (ctx) => {
				await ctx.db.insert("quickbooksEntityLinks", {
					orgId: org.orgId,
					entityType: "client",
					localId: clientId,
					qboId: "101",
					qboSyncToken: "0",
					lastSyncedAt: Date.now(),
				});
				await ctx.db.insert("quickbooksEntityLinks", {
					orgId: org.orgId,
					entityType: "invoice",
					localId: invoiceId,
					qboId: "202",
					qboSyncToken: "0",
					lastSyncedAt: Date.now(),
				});
			});

			const calls = stubQbo((url) => {
				if (url.includes("/customer")) {
					return { payload: { Customer: { Id: "101", SyncToken: "1" } } };
				}
				return { payload: { Invoice: { Id: "202", SyncToken: "1" } } };
			});

			const result = await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			expect(result.processed).toBe(1);
			// QBO rejects capitalized entity paths ("/Customer") with
			// "Unsupported Operation"; only lowercase is valid.
			expect(new URL(calls[0].url).pathname).toContain("/customer");
			expect(calls[0].body).toMatchObject({
				Id: "101",
				SyncToken: "0",
				sparse: true,
			});
			expect(new URL(calls[1].url).pathname).toContain("/invoice");
			expect(calls[1].body).toMatchObject({
				Id: "202",
				SyncToken: "0",
				sparse: true,
			});
			const jobs = await jobsFor(org.orgId);
			expect(jobs[0].status).toBe("succeeded");
		});

		it("recovers a stale SyncToken via lowercase re-GET and one retry", async () => {
			const { org, asOwner } = await setupOrg("w_stale");
			await connect(org.orgId);
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			await t.run(async (ctx) => {
				await ctx.db.insert("quickbooksEntityLinks", {
					orgId: org.orgId,
					entityType: "client",
					localId: clientId,
					qboId: "101",
					qboSyncToken: "0",
					lastSyncedAt: Date.now(),
				});
			});

			const calls = stubQbo((_url, body) => {
				if (!body) {
					// re-GET of the entity after the stale-token rejection
					return { payload: { Customer: { Id: "101", SyncToken: "3" } } };
				}
				if ((body as { SyncToken?: string }).SyncToken === "0") {
					return {
						status: 400,
						payload: {
							Fault: {
								type: "ValidationFault",
								Error: [{ code: "5010", Message: "Stale Object Error" }],
							},
						},
					};
				}
				return { payload: { Customer: { Id: "101", SyncToken: "4" } } };
			});

			await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			expect(new URL(calls[1].url).pathname).toContain("/customer/101");
			expect(calls[2].body).toMatchObject({ SyncToken: "3", sparse: true });
			const link = await linkFor(org.orgId, "client", clientId);
			expect(link?.qboSyncToken).toBe("4");
		});

		it("records a sync warning when Automated Sales Tax overrides the tax", async () => {
			const { org, asOwner } = await setupOrg("w_ast");
			await connect(org.orgId, { defaultServiceItemQboId: "9" });
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const now = Date.now();
			const invoiceId = await asOwner.mutation(api.invoices.create, {
				clientId,
				invoiceNumber: "INV-AST-1",
				status: "sent",
				subtotal: 100,
				taxAmount: 8,
				total: 108,
				issuedDate: now,
				dueDate: now + 30 * DAY,
			});
			await clearJobsOfType(org.orgId, "client");

			stubQbo((url) => {
				if (url.includes("/customer")) {
					return { payload: { Customer: { Id: "101", SyncToken: "0" } } };
				}
				return {
					payload: {
						Invoice: {
							Id: "202",
							SyncToken: "0",
							TxnTaxDetail: { TotalTax: 9.5 },
						},
					},
				};
			});

			await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			const link = await linkFor(org.orgId, "invoice", invoiceId);
			expect(link?.syncWarning).toBe(
				"QuickBooks adjusted the tax from $8.00 to $9.50.",
			);
		});

		it("holds an invoice job (no attempt burned) when setup is incomplete", async () => {
			const { org, asOwner } = await setupOrg("w_hold");
			await connect(org.orgId, { syncInvoicesOn: "created" });
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			await createInvoice(asOwner, clientId, "draft");
			await clearJobsOfType(org.orgId, "client");
			const calls = stubQbo(() => ({ payload: {} }));

			const before = Date.now();
			const result = await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			expect(result).toMatchObject({ processed: 0, held: 1, failed: 0 });
			expect(calls).toHaveLength(0);
			const jobs = await jobsFor(org.orgId);
			expect(jobs[0]).toMatchObject({ status: "pending", attempts: 0 });
			expect(jobs[0].runAfter).toBeGreaterThan(before + 10 * 60_000);
		});

		it("leaves jobs pending when the connection is not connected", async () => {
			const { org, asOwner } = await setupOrg("w_reauth");
			await connect(org.orgId);
			await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			await t.mutation(internal.quickbooks.markNeedsReauth, {
				orgId: org.orgId,
			});
			const calls = stubQbo(() => ({ payload: {} }));

			const result = await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			expect(result).toMatchObject({ processed: 0, held: 0, failed: 0 });
			expect(calls).toHaveLength(0);
			const jobs = await jobsFor(org.orgId);
			expect(jobs[0]).toMatchObject({ status: "pending", attempts: 0 });
		});

		it("pauses the batch and flips to needs_reauth on a 401", async () => {
			const { org, asOwner } = await setupOrg("w_401");
			await connect(org.orgId);
			await asOwner.mutation(api.clients.create, {
				companyName: "Acme One",
				status: "active",
			});
			await asOwner.mutation(api.clients.create, {
				companyName: "Acme Two",
				status: "active",
			});

			stubQbo(() => ({
				status: 401,
				payload: {
					Fault: {
						type: "AuthenticationFault",
						Error: [{ code: "3200", Message: "message=Unauthorized" }],
					},
				},
			}));

			await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			const connection = await t.run(async (ctx) =>
				ctx.db
					.query("quickbooksConnections")
					.withIndex("by_org", (q) => q.eq("orgId", org.orgId))
					.first(),
			);
			expect(connection?.status).toBe("needs_reauth");
			const jobs = await jobsFor(org.orgId);
			expect(jobs.every((job) => job.status === "pending")).toBe(true);
			expect(jobs.every((job) => job.attempts === 0)).toBe(true);
		});

		it("retries a rate limit with backoff instead of failing", async () => {
			const { org, asOwner } = await setupOrg("w_429");
			await connect(org.orgId);
			await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});

			stubQbo(() => ({
				status: 429,
				payload: { Fault: { Error: [{ code: "0", Message: "Throttled" }] } },
			}));

			const before = Date.now();
			await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			const jobs = await jobsFor(org.orgId);
			expect(jobs[0]).toMatchObject({ status: "pending", attempts: 1 });
			expect(jobs[0].runAfter).toBeGreaterThan(before + 55_000);
			expect(jobs[0].lastErrorCode).toBe("429");
		});

		it("holds a payment job until the invoice link exists", async () => {
			const { org, asOwner } = await setupOrg("w_pay_wait");
			await connect(org.orgId, {
				defaultServiceItemQboId: "9",
				depositAccountQboId: "88",
			});
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "sent");
			const paymentId = await asOwner.mutation(api.payments.create, {
				invoiceId,
				paymentAmount: 100,
				dueDate: Date.now() + DAY,
				description: "Full Payment",
				sortOrder: 0,
			});
			await t.run(async (ctx) => {
				await ctx.db.patch(paymentId, { status: "paid", paidAt: Date.now() });
			});
			await clearJobsOfType(org.orgId, "all");
			await seedJobFor(org.orgId, paymentId, "payment");
			const calls = stubQbo(() => ({ payload: {} }));

			const before = Date.now();
			const result = await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			expect(result).toMatchObject({ processed: 0, held: 1 });
			expect(calls).toHaveLength(0);
			const jobs = await jobsFor(org.orgId);
			const paymentJob = jobs.find((j) => j.entityType === "payment");
			expect(paymentJob).toMatchObject({ status: "pending", attempts: 0 });
			expect(paymentJob?.runAfter).toBeGreaterThanOrEqual(before + 60_000);
			// Backstop: the missing invoice job is queued so the hold can resolve —
			// a partially paid invoice created pre-connection has no other enqueue path.
			const invoiceJob = jobs.find((j) => j.entityType === "invoice");
			expect(invoiceJob).toMatchObject({
				status: "pending",
				localId: invoiceId,
			});
		});

		it("creates a QBO Payment once the invoice and client are linked", async () => {
			const { org, asOwner } = await setupOrg("w_pay");
			await connect(org.orgId, {
				defaultServiceItemQboId: "9",
				depositAccountQboId: "88",
			});
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "sent");
			const paymentId = await asOwner.mutation(api.payments.create, {
				invoiceId,
				paymentAmount: 100,
				dueDate: Date.now() + DAY,
				description: "Full Payment",
				sortOrder: 0,
			});
			await t.run(async (ctx) => {
				await ctx.db.patch(paymentId, { status: "paid", paidAt: Date.now() });
			});
			await clearJobsOfType(org.orgId, "all");
			await t.mutation(internal.quickbooks.upsertEntityLink, {
				orgId: org.orgId,
				entityType: "client",
				localId: clientId,
				qboId: "101",
				qboSyncToken: "0",
			});
			await t.mutation(internal.quickbooks.upsertEntityLink, {
				orgId: org.orgId,
				entityType: "invoice",
				localId: invoiceId,
				qboId: "202",
				qboSyncToken: "0",
			});
			await seedJobFor(org.orgId, paymentId, "payment");

			const calls = stubQbo(() => ({
				payload: { Payment: { Id: "303", SyncToken: "0" } },
			}));

			const result = await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			expect(result.processed).toBe(1);
			expect(calls[0].url).toContain("/payment");
			// Retry idempotency: creates carry the job's stable operation id.
			const [paymentJob] = await jobsFor(org.orgId);
			expect(calls[0].url).toContain(
				`requestid=${paymentId}-${paymentJob.operationId}`,
			);
			expect(calls[0].body).toMatchObject({
				TotalAmt: 100,
				DepositToAccountRef: { value: "88" },
				CustomerRef: { value: "101" },
			});
			expect((await linkFor(org.orgId, "payment", paymentId))?.qboId).toBe(
				"303",
			);
		});

		async function setupPaidPayment(prefix: string) {
			const { org, asOwner } = await setupOrg(prefix);
			await connect(org.orgId, { defaultServiceItemQboId: "9" });
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "sent");
			const paymentId = await asOwner.mutation(api.payments.create, {
				invoiceId,
				paymentAmount: 100,
				dueDate: Date.now() + DAY,
				description: "Full Payment",
				sortOrder: 0,
			});
			await t.run(async (ctx) => {
				await ctx.db.patch(paymentId, { status: "paid", paidAt: Date.now() });
			});
			await clearJobsOfType(org.orgId, "all");
			await t.mutation(internal.quickbooks.upsertEntityLink, {
				orgId: org.orgId,
				entityType: "client",
				localId: clientId,
				qboId: "101",
				qboSyncToken: "0",
			});
			await t.mutation(internal.quickbooks.upsertEntityLink, {
				orgId: org.orgId,
				entityType: "invoice",
				localId: invoiceId,
				qboId: "202",
				qboSyncToken: "0",
			});
			await seedJobFor(org.orgId, paymentId, "payment");
			return { org, paymentId };
		}

		it("self-heals a missing deposit account when QBO has Undeposited Funds", async () => {
			const { org, paymentId } = await setupPaidPayment("w_pay_heal");

			stubQbo((url) => {
				if (url.includes("/query")) {
					return {
						payload: {
							QueryResponse: {
								Account: [{ Id: "88", Name: "Undeposited Funds" }],
							},
						},
					};
				}
				return { payload: { Payment: { Id: "303", SyncToken: "0" } } };
			});

			const result = await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			expect(result.processed).toBe(1);
			expect((await linkFor(org.orgId, "payment", paymentId))?.qboId).toBe(
				"303",
			);
			const connection = await t.run(async (ctx) =>
				ctx.db
					.query("quickbooksConnections")
					.withIndex("by_org", (q) => q.eq("orgId", org.orgId))
					.first(),
			);
			expect(connection?.depositAccountQboId).toBe("88");
		});

		it("fails a payment actionably when QBO has no Undeposited Funds account", async () => {
			const { org } = await setupPaidPayment("w_pay_noUF");

			stubQbo((url) => {
				if (url.includes("/query")) {
					return { payload: { QueryResponse: {} } };
				}
				return { payload: { Payment: { Id: "303", SyncToken: "0" } } };
			});

			await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			const jobs = await jobsFor(org.orgId);
			expect(jobs[0].status).toBe("failed");
			expect(jobs[0].lastError).toContain("Undeposited Funds");
		});

		it("is idempotent for an already-linked payment", async () => {
			const { org, asOwner } = await setupOrg("w_pay_idem");
			await connect(org.orgId, {
				defaultServiceItemQboId: "9",
				depositAccountQboId: "88",
			});
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			const invoiceId = await createInvoice(asOwner, clientId, "sent");
			const paymentId = await asOwner.mutation(api.payments.create, {
				invoiceId,
				paymentAmount: 100,
				dueDate: Date.now() + DAY,
				description: "Full Payment",
				sortOrder: 0,
			});
			await clearJobsOfType(org.orgId, "all");
			await t.mutation(internal.quickbooks.upsertEntityLink, {
				orgId: org.orgId,
				entityType: "payment",
				localId: paymentId,
				qboId: "303",
				qboSyncToken: "0",
			});
			await seedJobFor(org.orgId, paymentId, "payment");
			const calls = stubQbo(() => ({ payload: {} }));

			const result = await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			expect(result.processed).toBe(1);
			expect(calls).toHaveLength(0);
		});

		it("terminally fails a job whose entity was deleted", async () => {
			const { org } = await setupOrg("w_gone");
			await connect(org.orgId);
			await seedJobFor(org.orgId, "not_a_real_id", "client");
			const calls = stubQbo(() => ({ payload: {} }));

			await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			expect(calls).toHaveLength(0);
			const jobs = await jobsFor(org.orgId);
			expect(jobs[0].status).toBe("failed");
			expect(jobs[0].lastError).toContain("no longer exists");
		});

		it("writes one client activity entry, on the first sync only", async () => {
			const { org, asOwner } = await setupOrg("w_activity");
			await connect(org.orgId);
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			stubQbo(() => ({
				payload: { Customer: { Id: "101", SyncToken: "0" } },
			}));

			await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});

			const syncEntries = async () =>
				await t.run(async (ctx) => {
					const rows = await ctx.db
						.query("activities")
						.withIndex("by_entity", (q) =>
							q.eq("entityType", "client").eq("entityId", clientId),
						)
						.collect();
					return rows.filter((row) =>
						row.description.startsWith("Synced to QuickBooks"),
					);
				});

			const first = await syncEntries();
			expect(first).toHaveLength(1);
			expect(first[0].description).toBe("Synced to QuickBooks as Acme Co");

			// A rename re-syncs the linked customer; the feed must not repeat.
			await asOwner.mutation(api.clients.update, {
				id: clientId,
				companyName: "Acme Landscaping",
			});
			await t.action(internal.quickbooksActions.processOrgJobs, {
				orgId: org.orgId,
			});
			expect(await syncEntries()).toHaveLength(1);
		});

		// ------------------------------------------------------------------
		// 2026-09-07 integrations audit remediation
		// ------------------------------------------------------------------

		describe("audit remediation", () => {
			const duplicateNameFault = {
				status: 400,
				payload: {
					Fault: {
						type: "ValidationFault",
						Error: [{ code: "6240", Message: "Duplicate Name Exists Error" }],
					},
				},
			};

			/** Worker runs scheduled for later than `after` (immediate kicks excluded). */
			async function pendingWorkerWakeups(after: number) {
				return await t.run(async (ctx) =>
					(await ctx.db.system.query("_scheduled_functions").collect()).filter(
						(row) =>
							row.name.includes("processOrgJobs") &&
							row.state.kind === "pending" &&
							row.scheduledTime > after,
					),
				);
			}

			it("reuses one requestid when a payment create committed but its response was lost", async () => {
				const { org, paymentId } = await setupPaidPayment("w_op_id");
				await connect(org.orgId, { depositAccountQboId: "88" });

				// Simulated Intuit: one remote Payment per distinct requestid.
				const remoteCreates = new Map<string, string>();
				let dropResponse = true;
				stubQbo((url) => {
					const requestId = new URL(url).searchParams.get("requestid")!;
					if (!remoteCreates.has(requestId)) {
						remoteCreates.set(requestId, String(remoteCreates.size + 1));
					}
					if (dropResponse) {
						dropResponse = false;
						throw new Error("Simulated response timeout after remote commit");
					}
					return {
						payload: {
							Payment: { Id: remoteCreates.get(requestId), SyncToken: "0" },
						},
					};
				});

				await t.action(internal.quickbooksActions.processOrgJobs, {
					orgId: org.orgId,
				});
				const [job] = await jobsFor(org.orgId);
				expect(job).toMatchObject({ status: "pending", attempts: 1 });

				await t.run(async (ctx) => {
					await ctx.db.patch(job._id, { runAfter: Date.now() - 1 });
				});
				await t.action(internal.quickbooksActions.processOrgJobs, {
					orgId: org.orgId,
				});

				expect(remoteCreates.size).toBe(1);
				expect(await linkFor(org.orgId, "payment", paymentId)).toMatchObject({
					qboId: "1",
				});
				expect((await jobsFor(org.orgId))[0].status).toBe("succeeded");
			});

			it("schedules a wakeup at the retry's backoff gate instead of waiting for the sweep", async () => {
				const { org, paymentId } = await setupPaidPayment("w_wakeup");
				await connect(org.orgId, { depositAccountQboId: "88" });
				stubQbo(() => {
					throw new Error("Simulated network failure");
				});

				const before = Date.now();
				await t.action(internal.quickbooksActions.processOrgJobs, {
					orgId: org.orgId,
				});

				const [job] = await jobsFor(org.orgId);
				expect(job).toMatchObject({ status: "pending", localId: paymentId });
				expect(job.runAfter).toBeGreaterThan(before);
				const wakeups = await pendingWorkerWakeups(before);
				expect(wakeups).toHaveLength(1);
				expect(wakeups[0].scheduledTime).toBe(job.runAfter);
			});

			it("schedules a wakeup for a job held on incomplete setup", async () => {
				const { org, asOwner } = await setupOrg("w_wakeup_hold");
				await connect(org.orgId, { syncInvoicesOn: "created" });
				const clientId = await asOwner.mutation(api.clients.create, {
					companyName: "Acme Co",
					status: "active",
				});
				await createInvoice(asOwner, clientId, "draft");
				await clearJobsOfType(org.orgId, "client");
				stubQbo(() => ({ payload: {} }));

				const before = Date.now();
				const result = await t.action(
					internal.quickbooksActions.processOrgJobs,
					{
						orgId: org.orgId,
					},
				);
				expect(result.held).toBe(1);

				const [job] = await jobsFor(org.orgId);
				const wakeups = await pendingWorkerWakeups(before);
				expect(wakeups).toHaveLength(1);
				expect(wakeups[0].scheduledTime).toBe(job.runAfter);
			});

			it("refuses to adopt a QBO Customer another client already owns", async () => {
				const { org, asOwner } = await setupOrg("w_dup_owned");
				await connect(org.orgId, { autoDisambiguateNames: false });
				const firstId = await asOwner.mutation(api.clients.create, {
					companyName: "Acme Co",
					status: "active",
				});
				const secondId = await asOwner.mutation(api.clients.create, {
					companyName: "Acme Co",
					status: "active",
				});
				await clearJobsOfType(org.orgId, "all");
				await t.mutation(internal.quickbooks.upsertEntityLink, {
					orgId: org.orgId,
					entityType: "client",
					localId: firstId,
					qboId: "555",
					qboSyncToken: "2",
				});
				await seedJobFor(org.orgId, secondId, "client");

				stubQbo((url) =>
					url.includes("/query")
						? {
								payload: {
									QueryResponse: {
										Customer: [
											{ Id: "555", SyncToken: "2", DisplayName: "Acme Co" },
										],
									},
								},
							}
						: duplicateNameFault,
				);

				await t.action(internal.quickbooksActions.processOrgJobs, {
					orgId: org.orgId,
				});

				const [job] = await jobsFor(org.orgId);
				expect(job.status).toBe("failed");
				expect(job.lastError).toContain('"Acme Co"');
				expect(job.lastError).toContain("linked to Acme Co in OneTool");
				expect(await linkFor(org.orgId, "client", secondId)).toBeNull();
				expect(await linkFor(org.orgId, "client", firstId)).toMatchObject({
					qboId: "555",
				});
			});

			it("a rejected Customer create retries under a fresh requestid", async () => {
				const { org, asOwner } = await setupOrg("w_customer_reject");
				await connect(org.orgId);
				const clientId = await asOwner.mutation(api.clients.create, {
					companyName: "Rejected Co",
					status: "active",
				});
				await clearJobsOfType(org.orgId, "all");
				const jobId = await seedJobFor(org.orgId, clientId, "client");
				const firstOperationId = (await t.run((ctx) => ctx.db.get(jobId)))
					?.operationId;

				const rejected = stubQbo(() => ({
					status: 400,
					payload: {
						Fault: {
							type: "ValidationFault",
							Error: [{ code: "2050", Message: "Invalid email" }],
						},
					},
				}));
				await t.action(internal.quickbooksActions.processOrgJobs, {
					orgId: org.orgId,
				});
				expect(rejected[0].url).toContain(
					`/customer?requestid=${clientId}-${firstOperationId}`,
				);
				const failed = await t.run((ctx) => ctx.db.get(jobId));
				expect(failed?.status).toBe("failed");
				expect(failed?.operationId).not.toBe(firstOperationId);

				await asOwner.mutation(api.quickbooks.retryJob, { jobId });
				const retried = stubQbo(() => ({
					payload: { Customer: { Id: "900", SyncToken: "0" } },
				}));
				await t.action(internal.quickbooksActions.processOrgJobs, {
					orgId: org.orgId,
				});
				expect(retried[0].url).toContain(
					`/customer?requestid=${clientId}-${failed?.operationId}`,
				);
				expect(await linkFor(org.orgId, "client", clientId)).toMatchObject({
					qboId: "900",
				});
			});

			it("disambiguates instead of adopting an owned Customer when the org allows it", async () => {
				const { org, asOwner } = await setupOrg("w_dup_owned_auto");
				await connect(org.orgId, { autoDisambiguateNames: true });
				const firstId = await asOwner.mutation(api.clients.create, {
					companyName: "Acme Co",
					status: "active",
				});
				const secondId = await asOwner.mutation(api.clients.create, {
					companyName: "Acme Co",
					status: "active",
				});
				await clearJobsOfType(org.orgId, "all");
				await t.mutation(internal.quickbooks.upsertEntityLink, {
					orgId: org.orgId,
					entityType: "client",
					localId: firstId,
					qboId: "555",
					qboSyncToken: "2",
				});
				const jobId = await seedJobFor(org.orgId, secondId, "client");
				const operationId = (await t.run((ctx) => ctx.db.get(jobId)))
					?.operationId;

				const calls = stubQbo((url, body) => {
					if (url.includes("/query")) {
						return {
							payload: {
								QueryResponse: {
									Customer: [
										{ Id: "555", SyncToken: "2", DisplayName: "Acme Co" },
									],
								},
							},
						};
					}
					const displayName = (body as { DisplayName: string }).DisplayName;
					return displayName === "Acme Co - 2"
						? { payload: { Customer: { Id: "556", SyncToken: "0" } } }
						: duplicateNameFault;
				});

				await t.action(internal.quickbooksActions.processOrgJobs, {
					orgId: org.orgId,
				});

				expect(await linkFor(org.orgId, "client", secondId)).toMatchObject({
					qboId: "556",
				});
				expect(
					calls.some((call) =>
						call.url.includes(`requestid=${secondId}-${operationId}-2`),
					),
				).toBe(true);
			});

			it("fails the invoice job when QuickBooks returns a different total, and holds its payment back", async () => {
				const { org, asOwner } = await setupOrg("w_total_drift");
				await connect(org.orgId, {
					defaultServiceItemQboId: "9",
					depositAccountQboId: "88",
				});
				const clientId = await asOwner.mutation(api.clients.create, {
					companyName: "Acme Co",
					status: "active",
				});
				const now = Date.now();
				const invoiceId = await asOwner.mutation(api.invoices.create, {
					clientId,
					invoiceNumber: "INV-DRIFT-1",
					status: "sent",
					subtotal: 100,
					total: 100,
					issuedDate: now,
					dueDate: now + 30 * DAY,
				});
				await clearJobsOfType(org.orgId, "client");

				const calls = stubQbo((url) => {
					if (url.includes("/customer")) {
						return { payload: { Customer: { Id: "101", SyncToken: "0" } } };
					}
					return {
						payload: {
							Invoice: {
								Id: "202",
								SyncToken: "0",
								TotalAmt: 108.25,
								TxnTaxDetail: { TotalTax: 8.25 },
							},
						},
					};
				});

				const result = await t.action(
					internal.quickbooksActions.processOrgJobs,
					{ orgId: org.orgId },
				);
				expect(result).toMatchObject({ processed: 0, failed: 1 });

				const invoiceJob = (await jobsFor(org.orgId)).find(
					(job) => job.entityType === "invoice",
				);
				expect(invoiceJob).toMatchObject({
					status: "failed",
					lastErrorCode: "total_mismatch",
				});
				expect(invoiceJob?.lastError).toContain("$108.25");
				expect(invoiceJob?.lastError).toContain("$100.00");
				// The QBO invoice exists, so the link stays for the corrective retry.
				const link = await linkFor(org.orgId, "invoice", invoiceId);
				expect(link).toMatchObject({ qboId: "202" });
				expect(link?.syncWarning).toContain("$108.25");

				// A settled payment must not post against the disputed invoice.
				const paymentId = await asOwner.mutation(api.payments.create, {
					invoiceId,
					paymentAmount: 100,
					dueDate: now + DAY,
					description: "Full Payment",
					sortOrder: 0,
				});
				await t.run(async (ctx) => {
					await ctx.db.patch(paymentId, { status: "paid", paidAt: now });
				});
				await clearJobsOfType(org.orgId, "payment");
				await seedJobFor(org.orgId, paymentId, "payment");
				const callsBefore = calls.length;

				await t.action(internal.quickbooksActions.processOrgJobs, {
					orgId: org.orgId,
				});

				expect(
					calls
						.slice(callsBefore)
						.some((call) => call.url.includes("/payment")),
				).toBe(false);
				const paymentJob = (await jobsFor(org.orgId)).find(
					(job) => job.entityType === "payment",
				);
				expect(paymentJob).toMatchObject({ status: "failed" });
				expect(paymentJob?.lastError).toContain("retry the invoice sync first");
				expect(await linkFor(org.orgId, "payment", paymentId)).toBeNull();
			});

			describe("item adoption", () => {
				function serviceItem(overrides: Record<string, unknown> = {}) {
					return {
						Id: "9",
						Name: "OneTool Service",
						SyncToken: "4",
						Type: "Service",
						IncomeAccountRef: { value: "1" },
						...overrides,
					};
				}

				function stubSetup(item: Record<string, unknown>) {
					return stubQbo((url) => {
						if (url.includes("/query")) {
							return url.includes("FROM%20Item")
								? { payload: { QueryResponse: { Item: [item] } } }
								: { payload: { QueryResponse: {} } };
						}
						return { payload: { Item: { Id: "9", SyncToken: "5" } } };
					});
				}

				async function connectionFor(orgId: Id<"organizations">) {
					return await t.run(async (ctx) =>
						ctx.db
							.query("quickbooksConnections")
							.withIndex("by_org", (q) => q.eq("orgId", orgId))
							.first(),
					);
				}

				it("repoints an existing OneTool Service item to the selected income account", async () => {
					const { org, asOwner } = await setupOrg("w_item_repoint");
					await connect(org.orgId);
					const calls = stubSetup(serviceItem());

					await asOwner.action(api.quickbooksActions.completeSetup, {
						incomeAccountQboId: "44",
						incomeAccountName: "Services",
					});

					const update = calls.find(
						(call) => call.url.includes("/item") && call.body !== undefined,
					);
					expect(update?.body).toEqual({
						Id: "9",
						SyncToken: "4",
						sparse: true,
						IncomeAccountRef: { value: "44" },
					});
					expect(await connectionFor(org.orgId)).toMatchObject({
						incomeAccountQboId: "44",
						defaultServiceItemQboId: "9",
					});
				});

				it("adopts an existing OneTool Service item as-is when it already posts to the selected account", async () => {
					const { org, asOwner } = await setupOrg("w_item_match");
					await connect(org.orgId);
					const calls = stubSetup(
						serviceItem({ IncomeAccountRef: { value: "44" } }),
					);

					await asOwner.action(api.quickbooksActions.completeSetup, {
						incomeAccountQboId: "44",
						incomeAccountName: "Services",
					});

					expect(calls.some((call) => call.body !== undefined)).toBe(false);
					expect(await connectionFor(org.orgId)).toMatchObject({
						defaultServiceItemQboId: "9",
					});
				});

				it("rejects setup when the OneTool Service name belongs to a non-Service item", async () => {
					const { org, asOwner } = await setupOrg("w_item_type");
					await connect(org.orgId);
					stubSetup(serviceItem({ Type: "Inventory" }));

					await expect(
						asOwner.action(api.quickbooksActions.completeSetup, {
							incomeAccountQboId: "44",
							incomeAccountName: "Services",
						}),
					).rejects.toThrow(/not a Service item/);
					expect(
						(await connectionFor(org.orgId))?.defaultServiceItemQboId,
					).toBeUndefined();
				});

				it("fails an invoice whose SKU name matches a non-Service QBO item", async () => {
					const { org, asOwner } = await setupOrg("w_sku_type");
					await connect(org.orgId, {
						defaultServiceItemQboId: "9",
						incomeAccountQboId: "44",
					});
					const clientId = await asOwner.mutation(api.clients.create, {
						companyName: "Acme Co",
						status: "active",
					});
					const skuId = await asOwner.mutation(api.skus.create, {
						name: "Lawn Mowing",
						unit: "visit",
						rate: 100,
					});
					const invoiceId = await createInvoice(asOwner, clientId, "sent");
					await asOwner.mutation(api.invoiceLineItems.create, {
						invoiceId,
						description: "Mowing visit",
						quantity: 1,
						unitPrice: 100,
						sortOrder: 0,
						skuId,
					});
					await clearJobsOfType(org.orgId, "client");

					const calls = stubQbo((url) => {
						if (url.includes("/query")) {
							return {
								payload: {
									QueryResponse: {
										Item: [
											{
												Id: "88",
												Name: "Lawn Mowing",
												SyncToken: "3",
												Type: "Inventory",
											},
										],
									},
								},
							};
						}
						if (url.includes("/customer")) {
							return { payload: { Customer: { Id: "101", SyncToken: "0" } } };
						}
						return { payload: { Invoice: { Id: "202", SyncToken: "0" } } };
					});

					await t.action(internal.quickbooksActions.processOrgJobs, {
						orgId: org.orgId,
					});

					const invoiceJob = (await jobsFor(org.orgId)).find(
						(job) => job.entityType === "invoice",
					);
					expect(invoiceJob?.status).toBe("failed");
					expect(invoiceJob?.lastError).toContain('"Lawn Mowing"');
					expect(await linkFor(org.orgId, "sku", skuId)).toBeNull();
					expect(calls.some((call) => call.url.includes("/invoice"))).toBe(
						false,
					);
				});
			});
		});

		// ------------------------------------------------------------------
		// Void on cancel
		// ------------------------------------------------------------------

		describe("refund receipts", () => {
			const PI = "pi_refund_test";

			/** Paid Stripe payment; `exported` links it (and its client/invoice) in QBO. */
			async function paidStripePayment(suffix: string, exported: boolean) {
				const { org, asOwner } = await setupOrg(suffix);
				await connect(org.orgId, {
					defaultServiceItemQboId: "9",
					depositAccountQboId: "88",
				});
				const clientId = await asOwner.mutation(api.clients.create, {
					companyName: "Acme Co",
					status: "active",
				});
				const invoiceId = await createInvoice(asOwner, clientId, "sent");
				const paymentId = await asOwner.mutation(api.payments.create, {
					invoiceId,
					paymentAmount: 100,
					dueDate: Date.now() + DAY,
					description: "Full Payment",
					sortOrder: 0,
				});
				await t.run(async (ctx) => {
					await ctx.db.patch(paymentId, {
						status: "paid",
						paidAt: Date.now(),
						stripePaymentIntentId: PI,
					});
				});
				await clearJobsOfType(org.orgId, "all");
				const link = (
					entityType: "client" | "invoice" | "payment",
					localId: string,
					qboId: string,
				) =>
					t.mutation(internal.quickbooks.upsertEntityLink, {
						orgId: org.orgId,
						entityType,
						localId,
						qboId,
						qboSyncToken: "0",
					});
				await link("client", clientId, "101");
				await link("invoice", invoiceId, "202");
				if (exported) await link("payment", paymentId, "303");
				return { org, paymentId, invoiceId };
			}

			function refund(
				orgId: Id<"organizations">,
				refunds: { id: string; amountCents: number; status?: string }[],
			) {
				return t.mutation(internal.payments.markRefundedFromWebhookInternal, {
					orgId,
					paymentIntentId: PI,
					refundedAt: Date.now(),
					refunds: refunds.map((r) => ({ status: "succeeded", ...r })),
				});
			}

			const refundJobs = async (orgId: Id<"organizations">) =>
				(await jobsFor(orgId)).filter((j) => j.entityType === "refund");

			it("posts a RefundReceipt for a settled refund of an exported payment", async () => {
				const { org, paymentId } = await paidStripePayment("w_refund", true);
				await refund(org.orgId, [{ id: "re_1", amountCents: 4000 }]);

				const [job] = await refundJobs(org.orgId);
				expect(job).toMatchObject({
					localId: "re_1",
					operation: "upsert",
					status: "pending",
					dedupeKey: "refund:re_1",
				});
				const calls = stubQbo(() => ({
					payload: { RefundReceipt: { Id: "404", SyncToken: "0" } },
				}));

				const result = await t.action(
					internal.quickbooksActions.processOrgJobs,
					{
						orgId: org.orgId,
					},
				);

				expect(result).toMatchObject({ processed: 1, failed: 0 });
				expect(calls).toHaveLength(1);
				expect(calls[0].url).toContain(
					`/refundreceipt?requestid=re_1-${job.operationId}`,
				);
				expect(calls[0].body).toMatchObject({
					TotalAmt: 40,
					CustomerRef: { value: "101" },
					DepositToAccountRef: { value: "88" },
					Line: [
						{
							Amount: 40,
							SalesItemLineDetail: {
								ItemRef: { value: "9" },
								TaxCodeRef: { value: "NON" },
							},
						},
					],
				});
				expect((await linkFor(org.orgId, "refund", "re_1"))?.qboId).toBe("404");
				// The historical Payment is never rewritten.
				expect(
					(await t.run((ctx) => ctx.db.get(paymentId)))?.paymentAmount,
				).toBe(100);
			});

			it("a redelivered refund event never queues a second receipt", async () => {
				const { org } = await paidStripePayment("w_refund_dup", true);
				await refund(org.orgId, [{ id: "re_1", amountCents: 4000 }]);
				await refund(org.orgId, [{ id: "re_1", amountCents: 4000 }]);
				expect(await refundJobs(org.orgId)).toHaveLength(1);

				const calls = stubQbo(() => ({
					payload: { RefundReceipt: { Id: "404", SyncToken: "0" } },
				}));
				await t.action(internal.quickbooksActions.processOrgJobs, {
					orgId: org.orgId,
				});
				await refund(org.orgId, [{ id: "re_1", amountCents: 4000 }]);

				expect(calls).toHaveLength(1);
				const jobs = await refundJobs(org.orgId);
				expect(jobs).toHaveLength(1);
				expect(jobs[0].status).toBe("succeeded");
			});

			it("posts nothing for a payment refunded in full before it exported", async () => {
				const { org, paymentId } = await paidStripePayment(
					"w_refund_full",
					false,
				);
				await seedJobFor(org.orgId, paymentId, "payment");
				await refund(org.orgId, [{ id: "re_full", amountCents: 10000 }]);
				expect((await t.run((ctx) => ctx.db.get(paymentId)))?.status).toBe(
					"refunded",
				);
				const calls = stubQbo(() => ({ payload: {} }));

				const result = await t.action(
					internal.quickbooksActions.processOrgJobs,
					{
						orgId: org.orgId,
					},
				);

				expect(result).toMatchObject({ processed: 2, failed: 0 });
				expect(calls).toHaveLength(0);
				const byType = Object.fromEntries(
					(await jobsFor(org.orgId)).map((j) => [j.entityType, j.status]),
				);
				expect(byType).toMatchObject({ payment: "ignored", refund: "ignored" });
				expect(await linkFor(org.orgId, "payment", paymentId)).toBeNull();
			});

			it("posts the payment and then the receipt for a partial refund", async () => {
				const { org, paymentId } = await paidStripePayment(
					"w_refund_partial",
					false,
				);
				await seedJobFor(org.orgId, paymentId, "payment");
				await refund(org.orgId, [{ id: "re_part", amountCents: 2500 }]);
				const calls = stubQbo((url) =>
					url.includes("/refundreceipt")
						? { payload: { RefundReceipt: { Id: "404", SyncToken: "0" } } }
						: { payload: { Payment: { Id: "303", SyncToken: "0" } } },
				);

				const result = await t.action(
					internal.quickbooksActions.processOrgJobs,
					{
						orgId: org.orgId,
					},
				);

				expect(result).toMatchObject({ processed: 2, failed: 0 });
				expect(calls.map((c) => c.url.includes("/refundreceipt"))).toEqual([
					false,
					true,
				]);
				expect(calls[0].body).toMatchObject({ TotalAmt: 100 });
				expect(calls[1].body).toMatchObject({ TotalAmt: 25 });
				expect((await linkFor(org.orgId, "payment", paymentId))?.qboId).toBe(
					"303",
				);
				expect((await linkFor(org.orgId, "refund", "re_part"))?.qboId).toBe(
					"404",
				);
			});

			it("retracts a queued receipt when Stripe later fails the refund", async () => {
				const { org } = await paidStripePayment("w_refund_fail", true);
				await refund(org.orgId, [{ id: "re_fail", amountCents: 4000 }]);

				await t.mutation(
					internal.payments.revertFailedRefundFromWebhookInternal,
					{
						orgId: org.orgId,
						paymentIntentId: PI,
						refundId: "re_fail",
						netRefundedAmountCents: 0,
						failureReason: "declined",
					},
				);

				const [job] = await refundJobs(org.orgId);
				expect(job.status).toBe("ignored");
				const ledger = await t.run((ctx) =>
					ctx.db
						.query("stripeRefunds")
						.withIndex("by_org_refund", (q) =>
							q.eq("orgId", org.orgId).eq("refundId", "re_fail"),
						)
						.unique(),
				);
				expect(ledger?.status).toBe("failed");
			});

			it("holds the receipt until the payment is in QuickBooks", async () => {
				const { org } = await paidStripePayment("w_refund_hold", false);
				await refund(org.orgId, [{ id: "re_hold", amountCents: 1000 }]);
				const calls = stubQbo(() => ({ payload: {} }));

				const result = await t.action(
					internal.quickbooksActions.processOrgJobs,
					{
						orgId: org.orgId,
					},
				);

				expect(result).toMatchObject({ processed: 0, held: 1 });
				expect(calls).toHaveLength(0);
			});
		});

		describe("void on cancel", () => {
			/** Linked, cancelled invoice with only its void job pending. */
			async function cancelledLinkedInvoice(suffix: string) {
				const { org, asOwner } = await setupOrg(suffix);
				await connect(org.orgId, { defaultServiceItemQboId: "9" });
				const clientId = await asOwner.mutation(api.clients.create, {
					companyName: "Acme Co",
					status: "active",
				});
				const invoiceId = await createInvoice(asOwner, clientId, "sent");
				await t.mutation(internal.quickbooks.upsertEntityLink, {
					orgId: org.orgId,
					entityType: "invoice",
					localId: invoiceId,
					qboId: "202",
					qboSyncToken: "0",
				});
				return { org, asOwner, clientId, invoiceId };
			}

			async function cancel(
				asOwner: ReturnType<typeof t.withIdentity>,
				orgId: Id<"organizations">,
				invoiceId: Id<"invoices">,
			) {
				await asOwner.mutation(api.invoices.update, {
					id: invoiceId,
					status: "cancelled",
				});
				await clearJobsOfType(orgId, "client");
			}

			const notFound = {
				status: 400,
				payload: {
					Fault: {
						type: "ValidationFault",
						Error: [{ code: "610", Message: "Object Not Found" }],
					},
				},
			};

			it("cancels instead of deleting a linked invoice and queues its void", async () => {
				const { org, asOwner, invoiceId } =
					await cancelledLinkedInvoice("w_void_remove");
				const paymentId = await asOwner.mutation(api.payments.create, {
					invoiceId,
					paymentAmount: 100,
					dueDate: Date.now() + DAY,
					description: "Full Payment",
					sortOrder: 0,
				});
				await t.run(async (ctx) => {
					await ctx.db.patch(paymentId, { status: "paid", paidAt: Date.now() });
				});
				await clearJobsOfType(org.orgId, "all");

				const result = await asOwner.mutation(api.invoices.remove, {
					id: invoiceId,
				});

				expect(result).toEqual({ id: invoiceId, outcome: "cancelled" });
				const { invoice, payment } = await t.run(async (ctx) => ({
					invoice: await ctx.db.get(invoiceId),
					payment: await ctx.db.get(paymentId),
				}));
				expect(invoice?.status).toBe("cancelled");
				expect(payment).not.toBeNull();
				const invoiceJobs = (await jobsFor(org.orgId)).filter(
					(j) => j.entityType === "invoice",
				);
				expect(invoiceJobs).toHaveLength(1);
				expect(invoiceJobs[0]).toMatchObject({
					operation: "void",
					status: "pending",
				});
			});

			it("cancels a paid, linked invoice on remove and queues its void", async () => {
				const { org, asOwner, invoiceId } =
					await cancelledLinkedInvoice("w_void_remove_paid");
				await asOwner.mutation(api.invoices.update, {
					id: invoiceId,
					status: "paid",
				});
				await clearJobsOfType(org.orgId, "all");

				const result = await asOwner.mutation(api.invoices.remove, {
					id: invoiceId,
				});

				expect(result).toEqual({ id: invoiceId, outcome: "cancelled" });
				expect((await t.run((ctx) => ctx.db.get(invoiceId)))?.status).toBe(
					"cancelled",
				);
				const invoiceJobs = (await jobsFor(org.orgId)).filter(
					(j) => j.entityType === "invoice",
				);
				expect(invoiceJobs).toHaveLength(1);
				expect(invoiceJobs[0]).toMatchObject({
					operation: "void",
					status: "pending",
				});
			});

			it("ignores a claimed create once the invoice is cancelled", async () => {
				const { org, asOwner } = await setupOrg("w_cancel_claimed");
				await connect(org.orgId, { defaultServiceItemQboId: "9" });
				const clientId = await asOwner.mutation(api.clients.create, {
					companyName: "Acme Co",
					status: "active",
				});
				const invoiceId = await createInvoice(asOwner, clientId, "sent");
				await clearJobsOfType(org.orgId, "client");
				// The cancel lands after the create job was queued, bypassing enqueue.
				await t.run(async (ctx) => {
					await ctx.db.patch(invoiceId, { status: "cancelled" });
				});
				const calls = stubQbo(() => ({ payload: {} }));

				const result = await t.action(
					internal.quickbooksActions.processOrgJobs,
					{ orgId: org.orgId },
				);

				expect(result).toMatchObject({ processed: 1, failed: 0 });
				expect(calls).toHaveLength(0);
				expect((await jobsFor(org.orgId))[0]).toMatchObject({
					operation: "upsert",
					status: "ignored",
				});
				expect(await linkFor(org.orgId, "invoice", invoiceId)).toBeNull();
			});

			it("voids when a claimed create finds the invoice cancelled and linked", async () => {
				const { org, asOwner, invoiceId } = await cancelledLinkedInvoice(
					"w_cancel_claimed_linked",
				);
				await clearJobsOfType(org.orgId, "all");
				await seedJobFor(org.orgId, invoiceId, "invoice");
				await t.run(async (ctx) => {
					await ctx.db.patch(invoiceId, { status: "cancelled" });
				});
				const calls = stubQbo((url) =>
					url.includes("operation=void")
						? { payload: { Invoice: { Id: "202", SyncToken: "4" } } }
						: { payload: { Invoice: { Id: "202", SyncToken: "3" } } },
				);

				const result = await t.action(
					internal.quickbooksActions.processOrgJobs,
					{ orgId: org.orgId },
				);

				expect(result).toMatchObject({ processed: 1, failed: 0 });
				expect(
					calls.map((c) => c.url.split("?")[0].split("/v3/company/")[1]),
				).toEqual([
					expect.stringContaining("/invoice/202"),
					expect.stringContaining("/invoice"),
				]);
				expect(calls[1].url).toContain("operation=void");
				expect((await jobsFor(org.orgId))[0].status).toBe("succeeded");
			});

			it("re-GETs a fresh SyncToken and voids the invoice", async () => {
				const { org, asOwner, invoiceId } =
					await cancelledLinkedInvoice("w_void");
				await cancel(asOwner, org.orgId, invoiceId);

				const calls = stubQbo((url) =>
					url.includes("operation=void")
						? { payload: { Invoice: { Id: "202", SyncToken: "4" } } }
						: { payload: { Invoice: { Id: "202", SyncToken: "3" } } },
				);

				const result = await t.action(
					internal.quickbooksActions.processOrgJobs,
					{ orgId: org.orgId },
				);

				expect(result.processed).toBe(1);
				expect(calls[0].url).toContain("/invoice/202");
				expect(calls[1].url).toContain("/invoice?operation=void");
				expect(calls[1].body).toEqual({ Id: "202", SyncToken: "3" });

				const jobs = await jobsFor(org.orgId);
				expect(jobs[0]).toMatchObject({
					operation: "void",
					status: "succeeded",
				});
				// Link kept, so a reactivation updates rather than re-creates.
				const link = await linkFor(org.orgId, "invoice", invoiceId);
				expect(link).toMatchObject({ qboId: "202", qboSyncToken: "4" });
				expect(link?.syncWarning).toBeUndefined();
			});

			it("treats a missing QuickBooks invoice as already voided", async () => {
				const { org, asOwner, invoiceId } =
					await cancelledLinkedInvoice("w_void_gone");
				await cancel(asOwner, org.orgId, invoiceId);

				const calls = stubQbo(() => notFound);

				const result = await t.action(
					internal.quickbooksActions.processOrgJobs,
					{ orgId: org.orgId },
				);

				expect(result).toMatchObject({ processed: 1, failed: 0 });
				expect(calls).toHaveLength(1);
				expect((await jobsFor(org.orgId))[0].status).toBe("succeeded");
				expect(await linkFor(org.orgId, "invoice", invoiceId)).toMatchObject({
					qboId: "202",
				});
			});

			it("warns when a synced payment referenced the voided invoice", async () => {
				const { org, asOwner, invoiceId } =
					await cancelledLinkedInvoice("w_void_paid");
				const paymentId = await asOwner.mutation(api.payments.create, {
					invoiceId,
					paymentAmount: 100,
					dueDate: Date.now() + DAY,
					description: "Full Payment",
					sortOrder: 0,
				});
				await t.mutation(internal.quickbooks.upsertEntityLink, {
					orgId: org.orgId,
					entityType: "payment",
					localId: paymentId,
					qboId: "301",
					qboSyncToken: "0",
				});
				await cancel(asOwner, org.orgId, invoiceId);
				await clearJobsOfType(org.orgId, "payment");

				stubQbo((url) =>
					url.includes("operation=void")
						? { payload: { Invoice: { Id: "202", SyncToken: "4" } } }
						: { payload: { Invoice: { Id: "202", SyncToken: "3" } } },
				);

				await t.action(internal.quickbooksActions.processOrgJobs, {
					orgId: org.orgId,
				});

				const link = await linkFor(org.orgId, "invoice", invoiceId);
				expect(link?.syncWarning).toContain("review it in QuickBooks");
			});

			it("skips the void when the invoice was reactivated after the claim", async () => {
				const { org, asOwner, invoiceId } =
					await cancelledLinkedInvoice("w_void_revived");
				await cancel(asOwner, org.orgId, invoiceId);
				// Flip the job back to a void by hand after reactivating, to model a
				// job claimed before the status changed.
				await asOwner.mutation(api.invoices.update, {
					id: invoiceId,
					status: "sent",
				});
				await t.run(async (ctx) => {
					const jobs = await ctx.db
						.query("quickbooksSyncJobs")
						.withIndex("by_org_status", (q) => q.eq("orgId", org.orgId))
						.collect();
					for (const job of jobs) {
						await ctx.db.patch(job._id, { operation: "void" });
					}
				});

				const calls = stubQbo(() => ({ payload: {} }));

				const result = await t.action(
					internal.quickbooksActions.processOrgJobs,
					{ orgId: org.orgId },
				);

				expect(result.processed).toBe(1);
				expect(calls).toHaveLength(0);
			});
		});

		// ------------------------------------------------------------------
		// Per-SKU Items (lazy catalog sync)
		// ------------------------------------------------------------------

		describe("per-SKU items", () => {
			/** Fully mapped connection: item ops need the income account. */
			async function connectMapped(orgId: Id<"organizations">) {
				await connect(orgId, {
					defaultServiceItemQboId: "9",
					incomeAccountQboId: "44",
				});
			}

			/** Line items are created through the public API. */
			async function addLine(
				asOwner: ReturnType<typeof t.withIdentity>,
				invoiceId: Id<"invoices">,
				skuId?: Id<"skus">,
			) {
				return await asOwner.mutation(api.invoiceLineItems.create, {
					invoiceId,
					description: "Mowing visit",
					quantity: 1,
					unitPrice: 100,
					sortOrder: 0,
					skuId,
				});
			}

			function itemRefOf(body: unknown): string | undefined {
				const line = (
					body as {
						Line?: Array<{
							SalesItemLineDetail?: { ItemRef?: { value: string } };
						}>;
					}
				).Line?.[0];
				return line?.SalesItemLineDetail?.ItemRef?.value;
			}

			it("creates a QBO Item for a line's SKU and points the line at it", async () => {
				const { org, asOwner } = await setupOrg("w_sku_new");
				await connectMapped(org.orgId);
				const clientId = await asOwner.mutation(api.clients.create, {
					companyName: "Acme Co",
					status: "active",
				});
				const skuId = await asOwner.mutation(api.skus.create, {
					name: "Lawn Mowing",
					unit: "visit",
					rate: 100,
				});
				const invoiceId = await createInvoice(asOwner, clientId, "sent");
				await addLine(asOwner, invoiceId, skuId);
				await clearJobsOfType(org.orgId, "client");

				const calls = stubQbo((url) => {
					if (url.includes("/query")) return { payload: { QueryResponse: {} } };
					if (url.includes("/customer")) {
						return { payload: { Customer: { Id: "101", SyncToken: "0" } } };
					}
					if (url.includes("/item")) {
						return {
							payload: {
								Item: { Id: "77", Name: "Lawn Mowing", SyncToken: "0" },
							},
						};
					}
					return { payload: { Invoice: { Id: "202", SyncToken: "0" } } };
				});

				const result = await t.action(
					internal.quickbooksActions.processOrgJobs,
					{ orgId: org.orgId },
				);
				expect(result.processed).toBe(1);

				const itemPost = calls.find((call) => call.url.includes("/item?"));
				const invoiceJob = (await jobsFor(org.orgId)).find(
					(job) => job.entityType === "invoice",
				);
				expect(itemPost?.url).toContain(
					`requestid=${skuId}-${invoiceJob?.operationId}`,
				);
				expect(itemPost?.body).toMatchObject({
					Name: "Lawn Mowing",
					Type: "Service",
					IncomeAccountRef: { value: "44" },
				});

				expect(await linkFor(org.orgId, "sku", skuId)).toMatchObject({
					qboId: "77",
				});
				const invoicePost = calls.find((call) => call.url.includes("/invoice"));
				expect(itemRefOf(invoicePost?.body)).toBe("77");
			});

			it("adopts an existing QBO Item with the same name instead of creating one", async () => {
				const { org, asOwner } = await setupOrg("w_sku_adopt");
				await connectMapped(org.orgId);
				const clientId = await asOwner.mutation(api.clients.create, {
					companyName: "Acme Co",
					status: "active",
				});
				const skuId = await asOwner.mutation(api.skus.create, {
					name: "Lawn Mowing",
					unit: "visit",
					rate: 100,
				});
				const invoiceId = await createInvoice(asOwner, clientId, "sent");
				await addLine(asOwner, invoiceId, skuId);
				await clearJobsOfType(org.orgId, "client");

				const calls = stubQbo((url) => {
					if (url.includes("/query")) {
						return {
							payload: {
								QueryResponse: {
									Item: [
										{
											Id: "88",
											Name: "Lawn Mowing",
											SyncToken: "3",
											Type: "Service",
										},
									],
								},
							},
						};
					}
					if (url.includes("/customer")) {
						return { payload: { Customer: { Id: "101", SyncToken: "0" } } };
					}
					return { payload: { Invoice: { Id: "202", SyncToken: "0" } } };
				});

				await t.action(internal.quickbooksActions.processOrgJobs, {
					orgId: org.orgId,
				});

				expect(calls.some((call) => call.url.includes("/item?"))).toBe(false);
				expect(await linkFor(org.orgId, "sku", skuId)).toMatchObject({
					qboId: "88",
					qboSyncToken: "3",
				});
				const invoicePost = calls.find((call) => call.url.includes("/invoice"));
				expect(itemRefOf(invoicePost?.body)).toBe("88");
			});

			it("keeps the generic item for a line with no SKU", async () => {
				const { org, asOwner } = await setupOrg("w_sku_none");
				await connectMapped(org.orgId);
				const clientId = await asOwner.mutation(api.clients.create, {
					companyName: "Acme Co",
					status: "active",
				});
				const invoiceId = await createInvoice(asOwner, clientId, "sent");
				await addLine(asOwner, invoiceId);
				await clearJobsOfType(org.orgId, "client");

				const calls = stubQbo((url) => {
					if (url.includes("/customer")) {
						return { payload: { Customer: { Id: "101", SyncToken: "0" } } };
					}
					return { payload: { Invoice: { Id: "202", SyncToken: "0" } } };
				});

				await t.action(internal.quickbooksActions.processOrgJobs, {
					orgId: org.orgId,
				});

				expect(calls.some((call) => call.url.includes("/item"))).toBe(false);
				const invoicePost = calls.find((call) => call.url.includes("/invoice"));
				expect(itemRefOf(invoicePost?.body)).toBe("9");
			});

			it("falls back to the generic item when the SKU was deleted", async () => {
				const { org, asOwner } = await setupOrg("w_sku_gone");
				await connectMapped(org.orgId);
				const clientId = await asOwner.mutation(api.clients.create, {
					companyName: "Acme Co",
					status: "active",
				});
				const skuId = await asOwner.mutation(api.skus.create, {
					name: "Lawn Mowing",
					unit: "visit",
					rate: 100,
				});
				const invoiceId = await createInvoice(asOwner, clientId, "sent");
				await addLine(asOwner, invoiceId, skuId);
				await asOwner.mutation(api.skus.permanentlyDelete, { id: skuId });
				await clearJobsOfType(org.orgId, "client");

				const calls = stubQbo((url) => {
					if (url.includes("/customer")) {
						return { payload: { Customer: { Id: "101", SyncToken: "0" } } };
					}
					return { payload: { Invoice: { Id: "202", SyncToken: "0" } } };
				});

				const result = await t.action(
					internal.quickbooksActions.processOrgJobs,
					{ orgId: org.orgId },
				);

				expect(result.processed).toBe(1);
				expect(calls.some((call) => call.url.includes("/item"))).toBe(false);
				const invoicePost = calls.find((call) => call.url.includes("/invoice"));
				expect(itemRefOf(invoicePost?.body)).toBe("9");
			});

			it("enqueues and sparse-updates the Item when a linked SKU is renamed", async () => {
				const { org, asOwner } = await setupOrg("w_sku_rename");
				await connectMapped(org.orgId);
				const skuId = await asOwner.mutation(api.skus.create, {
					name: "Lawn Mowing",
					unit: "visit",
					rate: 100,
				});
				await t.mutation(internal.quickbooks.upsertEntityLink, {
					orgId: org.orgId,
					entityType: "sku",
					localId: skuId,
					qboId: "77",
					qboSyncToken: "0",
				});

				await asOwner.mutation(api.skus.update, {
					id: skuId,
					name: "Lawn Care",
				});

				const jobs = await jobsFor(org.orgId);
				expect(jobs).toHaveLength(1);
				expect(jobs[0]).toMatchObject({
					entityType: "sku",
					localId: skuId,
					status: "pending",
				});

				const calls = stubQbo(() => ({
					payload: { Item: { Id: "77", Name: "Lawn Care", SyncToken: "1" } },
				}));

				const result = await t.action(
					internal.quickbooksActions.processOrgJobs,
					{ orgId: org.orgId },
				);

				expect(result.processed).toBe(1);
				// QBO rejects "/Item"; only the lowercase path works.
				expect(new URL(calls[0].url).pathname).toContain("/item");
				expect(calls[0].body).toMatchObject({
					Id: "77",
					SyncToken: "0",
					sparse: true,
					Name: "Lawn Care",
				});
				expect(await linkFor(org.orgId, "sku", skuId)).toMatchObject({
					qboSyncToken: "1",
				});
			});

			it("fails a rename terminally on a 6240 name collision (never adopts)", async () => {
				const { org, asOwner } = await setupOrg("w_sku_collide");
				await connectMapped(org.orgId);
				const skuId = await asOwner.mutation(api.skus.create, {
					name: "Lawn Mowing",
					unit: "visit",
					rate: 100,
				});
				await t.mutation(internal.quickbooks.upsertEntityLink, {
					orgId: org.orgId,
					entityType: "sku",
					localId: skuId,
					qboId: "77",
					qboSyncToken: "0",
				});
				await asOwner.mutation(api.skus.update, {
					id: skuId,
					name: "Lawn Care",
				});

				stubQbo(() => ({
					status: 400,
					payload: {
						Fault: {
							type: "ValidationFault",
							Error: [{ code: "6240", Message: "Duplicate Name Exists Error" }],
						},
					},
				}));

				await t.action(internal.quickbooksActions.processOrgJobs, {
					orgId: org.orgId,
				});

				const jobs = await jobsFor(org.orgId);
				expect(jobs[0].status).toBe("failed");
				expect(jobs[0].lastError).toContain(
					'An item named "Lawn Care" already exists in QuickBooks',
				);
				// The link still points at the original item.
				expect(await linkFor(org.orgId, "sku", skuId)).toMatchObject({
					qboId: "77",
				});
			});

			it("does not enqueue a rename for an unlinked SKU", async () => {
				const { org, asOwner } = await setupOrg("w_sku_unlinked");
				await connectMapped(org.orgId);
				const skuId = await asOwner.mutation(api.skus.create, {
					name: "Lawn Mowing",
					unit: "visit",
					rate: 100,
				});

				await asOwner.mutation(api.skus.update, {
					id: skuId,
					name: "Lawn Care",
				});
				// Rate-only edits never enqueue either.
				await asOwner.mutation(api.skus.update, { id: skuId, rate: 120 });

				expect(await jobsFor(org.orgId)).toHaveLength(0);
			});
		});
	});

	// ------------------------------------------------------------------
	// Realm reset
	// ------------------------------------------------------------------

	describe("resetConnection", () => {
		/** Links, jobs and an import run, so the reset has something to wipe. */
		async function seedQboState(
			org: { orgId: Id<"organizations">; userId: Id<"users"> },
			clientId: Id<"clients">,
		) {
			await t.mutation(internal.quickbooks.upsertEntityLink, {
				orgId: org.orgId,
				entityType: "client",
				localId: clientId,
				qboId: "101",
				qboSyncToken: "0",
			});
			await t.run(async (ctx) => {
				await ctx.db.insert("quickbooksSyncJobs", {
					orgId: org.orgId,
					entityType: "client",
					localId: clientId,
					operation: "upsert",
					status: "failed",
					attempts: 5,
					runAfter: Date.now(),
					dedupeKey: `client:${clientId}`,
				});
				const runId = await ctx.db.insert("quickbooksImportRuns", {
					orgId: org.orgId,
					realmId: `realm_${org.orgId}`,
					status: "completed",
					startedByUserId: org.userId,
					startedAt: Date.now(),
					totalFetched: 1,
					autoLinked: 1,
					imported: 0,
					ambiguous: 0,
					skipped: 0,
				});
				await ctx.db.insert("quickbooksImportRows", {
					orgId: org.orgId,
					runId,
					qboId: "101",
					qboDisplayName: "Acme Co",
					outcome: "auto_linked",
					linkedClientId: clientId,
				});
			});
		}

		async function qboStateCounts(orgId: Id<"organizations">) {
			return await t.run(async (ctx) => ({
				connections: (
					await ctx.db
						.query("quickbooksConnections")
						.withIndex("by_org", (q) => q.eq("orgId", orgId))
						.collect()
				).length,
				links: (
					await ctx.db
						.query("quickbooksEntityLinks")
						.withIndex("by_org_entity", (q) => q.eq("orgId", orgId))
						.collect()
				).length,
				jobs: (
					await ctx.db
						.query("quickbooksSyncJobs")
						.withIndex("by_org_status", (q) => q.eq("orgId", orgId))
						.collect()
				).length,
				importRuns: (
					await ctx.db
						.query("quickbooksImportRuns")
						.withIndex("by_org", (q) => q.eq("orgId", orgId))
						.collect()
				).length,
				importRows: (
					await ctx.db
						.query("quickbooksImportRows")
						.withIndex("by_org", (q) => q.eq("orgId", orgId))
						.collect()
				).length,
			}));
		}

		it("wipes links, jobs, import rows and the connection", async () => {
			const { org, asOwner } = await setupOrg("reset_ok");
			await connect(org.orgId);
			const clientId = await asOwner.mutation(api.clients.create, {
				companyName: "Acme Co",
				status: "active",
			});
			await seedQboState(org, clientId);
			expect(await qboStateCounts(org.orgId)).toMatchObject({
				connections: 1,
				links: 1,
				importRuns: 1,
				importRows: 1,
			});

			await asOwner.mutation(api.quickbooks.resetConnection, {});
			// The connection dies in the mutation; the sync data drains through
			// scheduled purge pages (and the revoke action fetches Intuit).
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => ({
					ok: true,
					status: 200,
					headers: { get: () => null },
					json: async () => ({}),
					text: async () => "",
				})),
			);
			expect((await qboStateCounts(org.orgId)).connections).toBe(0);
			await t.finishAllScheduledFunctions(vi.runAllTimers);

			expect(await qboStateCounts(org.orgId)).toEqual({
				connections: 0,
				links: 0,
				jobs: 0,
				importRuns: 0,
				importRows: 0,
			});
			// The client itself survives — only the QuickBooks mapping is gone.
			expect(await t.run(async (ctx) => ctx.db.get(clientId))).not.toBeNull();
		});

		it("resets a disconnected connection too", async () => {
			const { org, asOwner } = await setupOrg("reset_disc");
			await connect(org.orgId, { status: "disconnected" });

			await asOwner.mutation(api.quickbooks.resetConnection, {});
			await t.finishAllScheduledFunctions(vi.runAllTimers);

			expect(await qboStateCounts(org.orgId)).toMatchObject({
				connections: 0,
			});
		});

		it("throws when there is nothing to reset", async () => {
			const { asOwner } = await setupOrg("reset_none");
			await expect(
				asOwner.mutation(api.quickbooks.resetConnection, {}),
			).rejects.toThrow(/not connected/i);
		});

		it("rejects a non-owner member", async () => {
			const { org } = await setupOrg("reset_member");
			await connect(org.orgId);
			const member = await t.run(async (ctx) =>
				addMemberToOrg(ctx, org.orgId, {
					clerkUserId: "qbo_member_reset",
				}),
			);
			const asMember = t.withIdentity(
				createPremiumTestIdentity(member.clerkUserId, org.clerkOrgId),
			);

			await expect(
				asMember.mutation(api.quickbooks.resetConnection, {}),
			).rejects.toThrow(/owner/i);
			expect(await qboStateCounts(org.orgId)).toMatchObject({ connections: 1 });
		});
	});
});

// ============================================================================
// Invoice ship-to resolution (getSyncJobPayload)
// ============================================================================

describe("invoice sync payload job site", () => {
	let t: ReturnType<typeof setupConvexTest>;

	beforeEach(() => {
		t = setupConvexTest();
	});

	async function setupInvoice(
		suffix: string,
		options: { withPrimary?: boolean; withProjectProperty?: boolean },
	) {
		return await t.run(async (ctx) => {
			const org = await createTestOrg(ctx, {
				clerkUserId: `ship_user_${suffix}`,
				clerkOrgId: `ship_org_${suffix}`,
			});
			const clientId = await createTestClient(ctx, org.orgId);
			if (options.withPrimary) {
				await createTestClientProperty(ctx, org.orgId, clientId, {
					streetAddress: "1 Primary St",
					isPrimary: true,
				});
			}
			let projectId: Id<"projects"> | undefined;
			if (options.withProjectProperty) {
				const propertyId = await createTestClientProperty(
					ctx,
					org.orgId,
					clientId,
					{ streetAddress: "2 Job Site Rd", isPrimary: false },
				);
				projectId = await createTestProject(ctx, org.orgId, clientId);
				await ctx.db.patch(projectId, { propertyId });
			}
			const invoiceId = await createTestInvoice(ctx, org.orgId, clientId, {
				projectId,
			});
			return { orgId: org.orgId, invoiceId };
		});
	}

	async function jobSiteFor(
		suffix: string,
		options: {
			withPrimary?: boolean;
			withProjectProperty?: boolean;
		},
	) {
		const { orgId, invoiceId } = await setupInvoice(suffix, options);
		const payload = await t.query(internal.quickbooks.getSyncJobPayload, {
			orgId,
			entityType: "invoice",
			localId: invoiceId,
		});
		if (!payload || payload.kind !== "invoice") throw new Error("no payload");
		return payload.jobSite;
	}

	it("prefers the project's property", async () => {
		const jobSite = await jobSiteFor("project", {
			withPrimary: true,
			withProjectProperty: true,
		});
		expect(jobSite?.streetAddress).toBe("2 Job Site Rd");
	});

	it("falls back to the client's primary property", async () => {
		const jobSite = await jobSiteFor("primary", { withPrimary: true });
		expect(jobSite?.streetAddress).toBe("1 Primary St");
	});

	it("is null when the client has no property at all", async () => {
		const jobSite = await jobSiteFor("none", {});
		expect(jobSite).toBeNull();
	});
});
