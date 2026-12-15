import { convexTest } from "convex-test";
import type Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	buildCapabilityUpdatedEvent,
	buildExternalAccountCreatedEvent,
	buildExternalAccountUpdatedEvent,
	buildPayoutFailedEvent,
	buildPayoutPaidEvent,
	buildStripeEvent,
} from "./__tests__/fixtures/stripeEvents";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { __setStripeClientForTests } from "./stripeWebhookActions";
import { createTestOrg } from "./test.helpers";
import { setupConvexTest } from "./test.setup";

/**
 * Webhook integration tests for `stripeWebhookActions.handleEvent` covering
 * Phase 14.2 Plan 05's acceptance gates:
 *   - idempotent replay (Plan 01 already pinned the lifecycle row test;
 *     this re-asserts at the action layer)
 *   - account.updated patches org Connect status fields
 *   - charge.refunded transitions payment to "refunded"
 *   - checkout.session.completed happy path delegates to canonical paid
 *     mutation (FINDINGS M-1)
 *   - W-1 failed event becomes retryable on Stripe replay
 *   - W-4 incrementCheckoutAttemptCounter + persistPendingCheckoutSession
 *     lifecycle (the route-level twice-call mock test lives in apps/web —
 *     see SUMMARY notes; here we exercise the mutation contract)
 */

async function seedConnectedOrg(
	t: ReturnType<typeof convexTest>,
	overrides: { accountId: string } = { accountId: "acct_test_webhook" },
) {
	return await t.run(async (ctx) => {
		const { orgId, userId } = await createTestOrg(ctx, {
			clerkOrgId: `org_wh_${Math.random().toString(36).slice(2)}`,
		});
		await ctx.db.patch(orgId, {
			stripeConnectAccountId: overrides.accountId,
		});
		return { orgId, userId };
	});
}

/** charge.refund.updated reads the charge's live refunds to see what still stands. */
function mockRefundList(
	refunds: { id: string; amount: number; status: string }[],
) {
	__setStripeClientForTests({
		refunds: {
			list: vi.fn().mockReturnValue({
				autoPagingToArray: vi.fn().mockResolvedValue(refunds),
			}),
		},
	} as unknown as Parameters<typeof __setStripeClientForTests>[0]);
}

async function seedPayment(
	t: ReturnType<typeof convexTest>,
	args: {
		orgId: Id<"organizations">;
		publicToken: string;
		paymentAmount: number;
		paymentIntentId?: string;
	},
) {
	return await t.run(async (ctx) => {
		const clientId = await ctx.db.insert("clients", {
			orgId: args.orgId,
			companyName: "Webhook Test Client",
			status: "lead",
		});
		const invoiceId = await ctx.db.insert("invoices", {
			orgId: args.orgId,
			clientId,
			invoiceNumber: "INV-WH-001",
			status: "sent",
			subtotal: args.paymentAmount,
			total: args.paymentAmount,
			issuedDate: Date.now(),
			dueDate: Date.now() + 86400000,
			publicToken: `tok_inv_${Math.random().toString(36).slice(2)}`,
		});
		const paymentId = await ctx.db.insert("payments", {
			orgId: args.orgId,
			invoiceId,
			paymentAmount: args.paymentAmount,
			dueDate: Date.now() + 86400000,
			sortOrder: 0,
			status: "pending",
			publicToken: args.publicToken,
			stripePaymentIntentId: args.paymentIntentId,
		});
		return { clientId, invoiceId, paymentId };
	});
}

function buildHandleEventArgs(event: Stripe.Event) {
	return {
		eventId: event.id,
		eventType: event.type,
		account: event.account ?? null,
		created: event.created,
		data: event.data,
	};
}

describe("stripeWebhookActions.handleEvent integration", () => {
	let t: ReturnType<typeof convexTest>;

	beforeEach(() => {
		t = setupConvexTest();
	});

	afterEach(() => {
		__setStripeClientForTests(null);
	});

	it("idempotent replay: second call with same eventId returns duplicate=true and does not re-mark payment", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_idemp_1",
			paymentAmount: 50,
		});

		const event = buildStripeEvent({
			id: "evt_idemp_1",
			type: "checkout.session.completed",
			account: "acct_test_webhook",
			data: {
				object: {
					id: "cs_idemp_1",
					payment_intent: "pi_idemp_1",
					amount_total: 5000,
					metadata: { publicToken: "tok_idemp_1" },
				} as never,
			},
		});

		const first = await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);
		expect(first.duplicate).toBe(false);
		expect(first.orgFound).toBe(true);

		const paymentAfterFirst = await t.run((ctx) => ctx.db.get(paymentId));
		expect(paymentAfterFirst?.status).toBe("paid");
		const paidAtFirst = paymentAfterFirst?.paidAt;

		const second = await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);
		expect(second.duplicate).toBe(true);

		const paymentAfterSecond = await t.run((ctx) => ctx.db.get(paymentId));
		expect(paymentAfterSecond?.status).toBe("paid");
		// paidAt should not be re-stamped on the second (duplicate) call.
		expect(paymentAfterSecond?.paidAt).toBe(paidAtFirst);
	});

	it("charge.dispute.closed (lost) records the outcome and keeps the payment flagged", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_disp_lost",
			paymentAmount: 75,
			paymentIntentId: "pi_disp_lost",
		});
		const event = buildStripeEvent({
			id: "evt_disp_lost",
			type: "charge.dispute.closed",
			account: "acct_test_webhook",
			data: {
				object: {
					id: "dp_lost_1",
					payment_intent: "pi_disp_lost",
					status: "lost",
				} as never,
			},
		});
		const res = await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);
		expect(res.orgFound).toBe(true);
		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.disputeStatus).toBe("lost");
		expect(payment?.disputed).toBe(true);
		expect(payment?.disputeResolvedAt).toBeTypeOf("number");
	});

	it("charge.dispute.closed (won) clears the disputed flag", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_disp_won",
			paymentAmount: 75,
			paymentIntentId: "pi_disp_won",
		});
		await t.run((ctx) =>
			ctx.db.patch(paymentId, { disputed: true, disputeId: "dp_won_1" }),
		);
		const event = buildStripeEvent({
			id: "evt_disp_won",
			type: "charge.dispute.closed",
			account: "acct_test_webhook",
			data: {
				object: {
					id: "dp_won_1",
					payment_intent: "pi_disp_won",
					status: "won",
				} as never,
			},
		});
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);
		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.disputeStatus).toBe("won");
		expect(payment?.disputed).toBe(false);
	});

	it("charge.refund.updated (failed) reverts a recorded refund to paid", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { invoiceId, paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_refund_fail",
			paymentAmount: 120,
			paymentIntentId: "pi_refund_fail",
		});
		// A row refunded before `refundedAmount` existed: the whole amount is
		// implied, and unwinding it must still land on zero.
		await t.run((ctx) =>
			ctx.db.patch(paymentId, { status: "refunded", refundedAt: Date.now() }),
		);
		mockRefundList([{ id: "re_fail_1", amount: 12000, status: "failed" }]);
		const event = buildStripeEvent({
			id: "evt_refund_fail",
			type: "charge.refund.updated",
			account: "acct_test_webhook",
			data: {
				object: {
					id: "re_fail_1",
					payment_intent: "pi_refund_fail",
					charge: "ch_refund_fail",
					amount: 12000,
					status: "failed",
					failure_reason: "insufficient_funds",
				} as never,
			},
		});
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);
		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.status).toBe("paid");
		expect(payment?.refundedAt).toBeUndefined();
		expect(payment?.refundedAmount).toBeUndefined();
		// The money is collected again, so the invoice closes out.
		const invoice = await t.run((ctx) => ctx.db.get(invoiceId));
		expect(invoice?.status).toBe("paid");
	});

	it("charge.refund.updated (failed) unwinds only the failed refund's own amount", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_refund_partial_fail",
			paymentAmount: 120,
			paymentIntentId: "pi_refund_partial_fail",
		});
		// $50 + $70 refunded, so the row reads fully refunded; the $70 then fails.
		await t.run((ctx) =>
			ctx.db.patch(paymentId, {
				status: "refunded",
				refundedAt: Date.now(),
				refundedAmount: 120,
			}),
		);
		// The $50 refund still stands; only the $70 came back.
		mockRefundList([
			{ id: "re_ok_2", amount: 5000, status: "succeeded" },
			{ id: "re_fail_2", amount: 7000, status: "failed" },
		]);
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(
				buildStripeEvent({
					id: "evt_refund_partial_fail",
					type: "charge.refund.updated",
					account: "acct_test_webhook",
					data: {
						object: {
							id: "re_fail_2",
							payment_intent: "pi_refund_partial_fail",
							charge: "ch_refund_partial_fail",
							amount: 7000,
							status: "failed",
							failure_reason: "declined",
						} as never,
					},
				}),
			),
		);
		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.status).toBe("paid");
		expect(payment?.refundedAmount).toBe(50);
		expect(payment?.refundedAt).toBeGreaterThan(0);
	});

	it("account.application.deauthorized disables payment gating on the org", async () => {
		const { orgId } = await seedConnectedOrg(t);
		await t.run((ctx) =>
			ctx.db.patch(orgId, {
				stripeChargesEnabled: true,
				stripePayoutsEnabled: true,
			}),
		);
		const event = buildStripeEvent({
			id: "evt_deauth",
			type: "account.application.deauthorized",
			account: "acct_test_webhook",
			data: { object: { id: "ca_app_1", object: "application" } as never },
		});
		const res = await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);
		expect(res.orgFound).toBe(true);
		const org = await t.run((ctx) => ctx.db.get(orgId));
		expect(org?.stripeChargesEnabled).toBe(false);
		expect(org?.stripePayoutsEnabled).toBe(false);
		expect(org?.stripeRequirementsDisabledReason).toBe("platform.disconnected");
		expect(org?.stripeStatusEventCreated).toBe(event.created);
		const notifications = await t.run((ctx) =>
			ctx.db.query("notifications").collect(),
		);
		const disconnected = notifications.find(
			(n) => n.notificationType === "stripe_disconnected",
		);
		expect(disconnected).toBeDefined();
		expect(disconnected?.priority).toBe("high");
	});

	it("account.application.deauthorized older than the watermark is ignored", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const nowSec = Math.floor(Date.now() / 1000);
		await t.run((ctx) =>
			ctx.db.patch(orgId, {
				stripeChargesEnabled: true,
				stripePayoutsEnabled: true,
				stripeStatusEventCreated: nowSec,
			}),
		);
		const event = buildStripeEvent({
			id: "evt_deauth_stale",
			type: "account.application.deauthorized",
			account: "acct_test_webhook",
			created: nowSec - 100,
			data: { object: { id: "ca_app_2", object: "application" } as never },
		});
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);
		const org = await t.run((ctx) => ctx.db.get(orgId));
		expect(org?.stripeChargesEnabled).toBe(true);
		expect(org?.stripePayoutsEnabled).toBe(true);
	});

	it("capability.updated with a status this build does not know leaves the cache and watermark alone", async () => {
		const { orgId } = await seedConnectedOrg(t);
		await t.run((ctx) => ctx.db.patch(orgId, { stripeChargesEnabled: true }));
		const before = await t.run((ctx) => ctx.db.get(orgId));
		const event = buildStripeEvent({
			id: "evt_cap_unknown_status",
			type: "capability.updated",
			account: "acct_test_webhook",
			created: Math.floor(Date.now() / 1000),
			data: {
				object: {
					id: "card_payments",
					object: "capability",
					account: "acct_test_webhook",
					status: "some_future_status",
					requirements: { currently_due: [], disabled_reason: null },
				} as never,
			},
		});
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);
		const after = await t.run((ctx) => ctx.db.get(orgId));
		expect(after?.stripeChargesEnabled).toBe(true);
		expect(after?.stripeStatusEventCreated).toBe(
			before?.stripeStatusEventCreated,
		);
	});

	it("capability.updated advances the watermark so an older account.updated cannot undo it", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const nowSec = Math.floor(Date.now() / 1000);
		await t.run((ctx) => ctx.db.patch(orgId, { stripeChargesEnabled: false }));
		const capabilityEvent = buildStripeEvent({
			id: "evt_cap_watermark",
			type: "capability.updated",
			account: "acct_test_webhook",
			created: nowSec,
			data: {
				object: {
					id: "card_payments",
					object: "capability",
					account: "acct_test_webhook",
					status: "active",
					requirements: { currently_due: [], disabled_reason: null },
				} as never,
			},
		});
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(capabilityEvent),
		);
		const afterCapability = await t.run((ctx) => ctx.db.get(orgId));
		expect(afterCapability?.stripeChargesEnabled).toBe(true);
		expect(afterCapability?.stripeStatusEventCreated).toBe(nowSec);

		// Older full snapshot delivered late must not undo the newer capability.
		const staleAccountEvent = buildStripeEvent({
			id: "evt_acct_stale_vs_cap",
			type: "account.updated",
			account: "acct_test_webhook",
			created: nowSec - 60,
			data: {
				object: {
					id: "acct_test_webhook",
					charges_enabled: false,
					payouts_enabled: false,
					details_submitted: true,
					requirements: { currently_due: [], disabled_reason: null },
				} as never,
			},
		});
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(staleAccountEvent),
		);
		const afterStale = await t.run((ctx) => ctx.db.get(orgId));
		expect(afterStale?.stripeChargesEnabled).toBe(true);
	});

	it("charge.dispute.updated (open) records the interim status without resolving", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_disp_open",
			paymentAmount: 60,
			paymentIntentId: "pi_disp_open",
		});
		await t.run((ctx) =>
			ctx.db.patch(paymentId, { disputed: true, disputeId: "dp_open_1" }),
		);
		const event = buildStripeEvent({
			id: "evt_disp_open",
			type: "charge.dispute.updated",
			account: "acct_test_webhook",
			data: {
				object: {
					id: "dp_open_1",
					payment_intent: "pi_disp_open",
					status: "needs_response",
				} as never,
			},
		});
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);
		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.disputeStatus).toBe("needs_response");
		expect(payment?.disputed).toBe(true);
		expect(payment?.disputeResolvedAt).toBeUndefined();
	});

	it("late charge.dispute.updated after close does not overwrite the outcome", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_disp_late",
			paymentAmount: 90,
			paymentIntentId: "pi_disp_late",
		});
		const closedEvent = buildStripeEvent({
			id: "evt_disp_late_closed",
			type: "charge.dispute.closed",
			account: "acct_test_webhook",
			data: {
				object: {
					id: "dp_late_1",
					payment_intent: "pi_disp_late",
					status: "lost",
				} as never,
			},
		});
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(closedEvent),
		);
		const lateUpdate = buildStripeEvent({
			id: "evt_disp_late_update",
			type: "charge.dispute.updated",
			account: "acct_test_webhook",
			data: {
				object: {
					id: "dp_late_1",
					payment_intent: "pi_disp_late",
					status: "under_review",
				} as never,
			},
		});
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(lateUpdate),
		);
		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.disputeStatus).toBe("lost");
		expect(payment?.disputed).toBe(true);
		expect(payment?.disputeResolvedAt).toBeTypeOf("number");
	});

	it("an update for a new dispute id reopens a payment whose earlier dispute closed", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_disp_second",
			paymentAmount: 90,
			paymentIntentId: "pi_disp_second",
		});
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(
				buildStripeEvent({
					id: "evt_disp_second_closed",
					type: "charge.dispute.closed",
					account: "acct_test_webhook",
					data: {
						object: {
							id: "dp_second_1",
							payment_intent: "pi_disp_second",
							status: "won",
						} as never,
					},
				}),
			),
		);
		// The second dispute's created event is late; its update lands first.
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(
				buildStripeEvent({
					id: "evt_disp_second_update",
					type: "charge.dispute.updated",
					account: "acct_test_webhook",
					data: {
						object: {
							id: "dp_second_2",
							payment_intent: "pi_disp_second",
							status: "needs_response",
						} as never,
					},
				}),
			),
		);
		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.disputeId).toBe("dp_second_2");
		expect(payment?.disputeStatus).toBe("needs_response");
		expect(payment?.disputed).toBe(true);
		expect(payment?.disputeResolvedAt).toBeUndefined();
	});

	it("checkout.session.expired clears the cached pending session fields", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_cs_expired",
			paymentAmount: 40,
		});
		await t.run((ctx) =>
			ctx.db.patch(paymentId, {
				pendingCheckoutSessionId: "cs_expired_1",
				pendingCheckoutSessionUrl: "https://checkout.stripe.com/c/expired",
				pendingCheckoutSessionExpiresAt: Date.now() + 60_000,
			}),
		);
		const event = buildStripeEvent({
			id: "evt_cs_expired",
			type: "checkout.session.expired",
			account: "acct_test_webhook",
			data: { object: { id: "cs_expired_1" } as never },
		});
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);
		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.pendingCheckoutSessionId).toBeUndefined();
		expect(payment?.pendingCheckoutSessionUrl).toBeUndefined();
		expect(payment?.pendingCheckoutSessionExpiresAt).toBeUndefined();
	});

	it("account.updated patches org Connect status cache", async () => {
		const { orgId } = await seedConnectedOrg(t);

		const event = buildStripeEvent({
			id: "evt_acct_updated_1",
			type: "account.updated",
			account: "acct_test_webhook",
			data: {
				object: {
					id: "acct_test_webhook",
					charges_enabled: true,
					payouts_enabled: true,
					details_submitted: true,
					requirements: { currently_due: [], disabled_reason: null },
				} as never,
			},
		});

		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);

		const org = await t.run((ctx) => ctx.db.get(orgId));
		expect(org?.stripeChargesEnabled).toBe(true);
		expect(org?.stripePayoutsEnabled).toBe(true);
		expect(org?.stripeDetailsSubmitted).toBe(true);
	});

	/** charge.refunded payload; amount_refunded is cumulative on the charge. */
	function refundedChargeEvent(args: {
		eventId: string;
		chargeId: string;
		paymentIntentId: string;
		amountCents: number;
		amountRefundedCents: number;
		/** Defaults to one succeeded refund for the whole refunded amount. */
		refunds?: { id: string; amount: number; status: string }[];
	}) {
		return buildHandleEventArgs(
			buildStripeEvent({
				id: args.eventId,
				type: "charge.refunded",
				account: "acct_test_webhook",
				data: {
					object: {
						id: args.chargeId,
						payment_intent: args.paymentIntentId,
						amount: args.amountCents,
						amount_captured: args.amountCents,
						amount_refunded: args.amountRefundedCents,
						refunded: args.amountRefundedCents >= args.amountCents,
						refunds: {
							data: args.refunds ?? [
								{
									id: `re_${args.chargeId}`,
									amount: args.amountRefundedCents,
									status: "succeeded",
								},
							],
						},
					} as never,
				},
			}),
		);
	}

	it("charge.refunded lists the charge's refunds when the event omits them", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_refund_list",
			paymentAmount: 80,
			paymentIntentId: "pi_refund_list",
		});
		await t.run((ctx) =>
			ctx.db.patch(paymentId, { status: "paid", paidAt: Date.now() }),
		);
		mockRefundList([{ id: "re_listed", amount: 3000, status: "succeeded" }]);
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(
				buildStripeEvent({
					id: "evt_refund_list",
					type: "charge.refunded",
					account: "acct_test_webhook",
					data: {
						object: {
							id: "ch_refund_list",
							payment_intent: "pi_refund_list",
							amount: 8000,
							amount_captured: 8000,
							amount_refunded: 3000,
							refunded: false,
						} as never,
					},
				}),
			),
		);
		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.refundedAmount).toBe(30);
	});

	it("charge.refunded fetches the full refund list when the event's is truncated", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_refund_more",
			paymentAmount: 80,
			paymentIntentId: "pi_refund_more",
		});
		await t.run((ctx) =>
			ctx.db.patch(paymentId, { status: "paid", paidAt: Date.now() }),
		);
		mockRefundList([
			{ id: "re_more_1", amount: 1000, status: "succeeded" },
			{ id: "re_more_2", amount: 2000, status: "succeeded" },
		]);
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(
				buildStripeEvent({
					id: "evt_refund_more",
					type: "charge.refunded",
					account: "acct_test_webhook",
					data: {
						object: {
							id: "ch_refund_more",
							payment_intent: "pi_refund_more",
							amount: 8000,
							amount_captured: 8000,
							amount_refunded: 3000,
							refunded: false,
							refunds: {
								has_more: true,
								data: [{ id: "re_more_1", amount: 1000, status: "succeeded" }],
							},
						} as never,
					},
				}),
			),
		);
		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.refundedAmount).toBe(30);
	});

	it("refund.updated (succeeded) records a bank refund that settled after creation", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_refund_settled",
			paymentAmount: 80,
			paymentIntentId: "pi_refund_settled",
		});
		await t.run((ctx) =>
			ctx.db.patch(paymentId, { status: "paid", paidAt: Date.now() }),
		);
		mockRefundList([{ id: "re_settled", amount: 2000, status: "succeeded" }]);
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(
				buildStripeEvent({
					id: "evt_refund_settled",
					type: "refund.updated",
					account: "acct_test_webhook",
					data: {
						object: {
							id: "re_settled",
							payment_intent: "pi_refund_settled",
							charge: "ch_refund_settled",
							amount: 2000,
							status: "succeeded",
						} as never,
					},
				}),
			),
		);
		const { payment, ledger } = await t.run(async (ctx) => ({
			payment: await ctx.db.get(paymentId),
			ledger: (await ctx.db.query("stripeRefunds").collect()).find(
				(r) => r.refundId === "re_settled",
			),
		}));
		expect(payment?.refundedAmount).toBe(20);
		expect(ledger?.status).toBe("succeeded");
	});

	it("charge.refunded that lands before payment_intent.succeeded is parked, then replayed once the payment settles", async () => {
		const accountId = "acct_test_webhook";
		const { orgId } = await seedConnectedOrg(t);
		const { invoiceId, paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_refund_early",
			paymentAmount: 200,
		});
		await t.run((ctx) =>
			ctx.db.patch(paymentId, { pendingPaymentIntentId: "pi_refund_early" }),
		);

		const early = await t.action(
			internal.stripeWebhookActions.handleEvent,
			refundedChargeEvent({
				eventId: "evt_refund_early",
				chargeId: "ch_refund_early",
				paymentIntentId: "pi_refund_early",
				amountCents: 20000,
				amountRefundedCents: 6000,
			}),
		);
		expect(early.orgFound).toBe(true);
		const parked = await t.run(async (ctx) =>
			(await ctx.db.query("stripeWebhookEvents").collect()).find(
				(r) => r.stripeEventId === "evt_refund_early",
			),
		);
		expect(parked?.status).toBe("unresolved");
		expect(parked?.paymentIntentId).toBe("pi_refund_early");
		expect(
			(await t.run((ctx) => ctx.db.get(paymentId)))?.refundedAmount,
		).toBeUndefined();

		__setStripeClientForTests({
			charges: { retrieve: vi.fn().mockResolvedValue({}) },
		} as unknown as Parameters<typeof __setStripeClientForTests>[0]);
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(
				buildStripeEvent({
					id: "evt_pi_succeeded_late",
					type: "payment_intent.succeeded",
					account: accountId,
					data: {
						object: {
							id: "pi_refund_early",
							amount_received: 20000,
							latest_charge: "ch_refund_early",
							metadata: { paymentId },
						} as never,
					},
				}),
			),
		);

		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.status).toBe("paid");
		expect(payment?.stripePaymentIntentId).toBe("pi_refund_early");
		expect(payment?.refundedAmount).toBe(60);
		// $60 is owed again, so the invoice is not paid.
		expect((await t.run((ctx) => ctx.db.get(invoiceId)))?.status).toBe("sent");
		const replayed = await t.run((ctx) => ctx.db.get(parked!._id));
		expect(replayed?.status).toBe("processed");
	});

	it("a stale charge.refunded cannot re-add a refund that already failed", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_refund_stale",
			paymentAmount: 120,
			paymentIntentId: "pi_refund_stale",
		});
		await t.run((ctx) =>
			ctx.db.patch(paymentId, {
				status: "refunded",
				refundedAt: Date.now(),
				refundedAmount: 120,
			}),
		);
		mockRefundList([
			{ id: "re_stale_ok", amount: 5000, status: "succeeded" },
			{ id: "re_stale_fail", amount: 7000, status: "failed" },
		]);
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(
				buildStripeEvent({
					id: "evt_refund_stale_fail",
					type: "refund.failed",
					account: "acct_test_webhook",
					data: {
						object: {
							id: "re_stale_fail",
							payment_intent: "pi_refund_stale",
							charge: "ch_refund_stale",
							amount: 7000,
							status: "failed",
							failure_reason: "declined",
						} as never,
					},
				}),
			),
		);
		expect((await t.run((ctx) => ctx.db.get(paymentId)))?.refundedAmount).toBe(
			50,
		);

		// An older snapshot in which the $70 refund was still pending.
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			refundedChargeEvent({
				eventId: "evt_refund_stale_snapshot",
				chargeId: "ch_refund_stale",
				paymentIntentId: "pi_refund_stale",
				amountCents: 12000,
				amountRefundedCents: 12000,
				refunds: [
					{ id: "re_stale_ok", amount: 5000, status: "succeeded" },
					{ id: "re_stale_fail", amount: 7000, status: "pending" },
				],
			}),
		);
		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.refundedAmount).toBe(50);
		expect(payment?.status).toBe("paid");
	});

	it("refund.updated with status canceled reverses the refund; other statuses are ignored", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_refund_cancel",
			paymentAmount: 90,
			paymentIntentId: "pi_refund_cancel",
		});
		await t.run((ctx) =>
			ctx.db.patch(paymentId, {
				status: "refunded",
				refundedAt: Date.now(),
				refundedAmount: 90,
			}),
		);
		const refundUpdated = (id: string, status: string) =>
			buildHandleEventArgs(
				buildStripeEvent({
					id,
					type: "refund.updated",
					account: "acct_test_webhook",
					data: {
						object: {
							id: "re_cancel_1",
							payment_intent: "pi_refund_cancel",
							charge: "ch_refund_cancel",
							amount: 9000,
							status,
						} as never,
					},
				}),
			);

		await t.action(
			internal.stripeWebhookActions.handleEvent,
			refundUpdated("evt_refund_upd_pending", "pending"),
		);
		expect((await t.run((ctx) => ctx.db.get(paymentId)))?.status).toBe(
			"refunded",
		);

		mockRefundList([{ id: "re_cancel_1", amount: 9000, status: "canceled" }]);
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			refundUpdated("evt_refund_upd_canceled", "canceled"),
		);
		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.status).toBe("paid");
		expect(payment?.refundedAmount).toBeUndefined();
		expect(payment?.revertedRefundIds).toEqual(["re_cancel_1"]);
		const refundNotifications = await t.run(async (ctx) =>
			(await ctx.db.query("notifications").collect()).filter(
				(n) => n.notificationType === "refund_failed",
			),
		);
		expect(refundNotifications).toHaveLength(1);
		expect(refundNotifications[0]?.message).toContain("was canceled");
	});

	it("charge.dispute.created persists Stripe's evidence deadline and points at Payments settings", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_disp_due",
			paymentAmount: 75,
			paymentIntentId: "pi_disp_due",
		});
		const dueBySec = Math.floor(Date.now() / 1000) + 14 * 24 * 60 * 60;
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(
				buildStripeEvent({
					id: "evt_disp_due",
					type: "charge.dispute.created",
					account: "acct_test_webhook",
					data: {
						object: {
							id: "dp_due_1",
							payment_intent: "pi_disp_due",
							status: "needs_response",
							evidence_details: { due_by: dueBySec },
						} as never,
					},
				}),
			),
		);
		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.disputed).toBe(true);
		expect(payment?.disputeStatus).toBe("needs_response");
		expect(payment?.disputeEvidenceDueBy).toBe(dueBySec * 1000);
		const notifications = await t.run((ctx) =>
			ctx.db.query("notifications").collect(),
		);
		expect(notifications).toHaveLength(1);
		const message = notifications[0]!.message;
		expect(message).toContain(
			new Date(dueBySec * 1000).toLocaleString("en-US", {
				month: "long",
				day: "numeric",
				year: "numeric",
				hour: "numeric",
				minute: "2-digit",
				timeZone: "UTC",
			}) + " UTC",
		);
		expect(message).toContain("Payments");
		expect(message).not.toContain("7 days");
		expect(message).not.toContain("Stripe Dashboard");
	});

	it("charge.dispute.created for an already-resolved dispute id does not reopen it", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_disp_reopen",
			paymentAmount: 75,
			paymentIntentId: "pi_disp_reopen",
		});
		await t.run((ctx) =>
			ctx.db.patch(paymentId, {
				disputed: false,
				disputeId: "dp_reopen_1",
				disputeStatus: "won",
				disputeResolvedAt: Date.now(),
			}),
		);
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(
				buildStripeEvent({
					id: "evt_disp_reopen",
					type: "charge.dispute.created",
					account: "acct_test_webhook",
					data: {
						object: {
							id: "dp_reopen_1",
							payment_intent: "pi_disp_reopen",
							status: "needs_response",
							evidence_details: { due_by: null },
						} as never,
					},
				}),
			),
		);
		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.disputed).toBe(false);
		expect(payment?.disputeStatus).toBe("won");
		expect(
			await t.run((ctx) => ctx.db.query("notifications").collect()),
		).toHaveLength(0);
	});

	it("charge.refunded transitions a fully refunded payment to refunded", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_refund_1",
			paymentAmount: 25,
			paymentIntentId: "pi_refund_1",
		});

		await t.action(
			internal.stripeWebhookActions.handleEvent,
			refundedChargeEvent({
				eventId: "evt_refund_1",
				chargeId: "ch_refund_1",
				paymentIntentId: "pi_refund_1",
				amountCents: 2500,
				amountRefundedCents: 2500,
			}),
		);

		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.status).toBe("refunded");
		expect(payment?.refundedAt).toBeGreaterThan(0);
		expect(payment?.refundedAmount).toBe(25);
	});

	it("charge.refunded records a partial refund without unsettling the row", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { invoiceId, paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_refund_partial",
			paymentAmount: 200,
			paymentIntentId: "pi_refund_partial",
		});
		await t.run(async (ctx) => {
			await ctx.db.patch(paymentId, { status: "paid", paidAt: Date.now() });
			await ctx.db.patch(invoiceId, { status: "paid", paidAt: Date.now() });
		});

		await t.action(
			internal.stripeWebhookActions.handleEvent,
			refundedChargeEvent({
				eventId: "evt_refund_partial",
				chargeId: "ch_refund_partial",
				paymentIntentId: "pi_refund_partial",
				amountCents: 20000,
				amountRefundedCents: 6000,
			}),
		);

		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.status).toBe("paid");
		expect(payment?.refundedAmount).toBe(60);
		// An invoice is paid iff its balance is zero, and $60 is owed again.
		const invoice = await t.run((ctx) => ctx.db.get(invoiceId));
		expect(invoice?.status).toBe("sent");
	});

	it("charge.refunded is idempotent on replay: the cumulative amount is written once", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_refund_replay",
			paymentAmount: 200,
			paymentIntentId: "pi_refund_replay",
		});
		await t.run((ctx) =>
			ctx.db.patch(paymentId, { status: "paid", paidAt: Date.now() }),
		);

		const refundNotifications = () =>
			t.run(async (ctx) =>
				(await ctx.db.query("notifications").collect()).filter(
					(n) => n.notificationType === "charge_refunded",
				),
			);

		for (const eventId of ["evt_replay_a", "evt_replay_b"]) {
			await t.action(
				internal.stripeWebhookActions.handleEvent,
				refundedChargeEvent({
					eventId,
					chargeId: "ch_refund_replay",
					paymentIntentId: "pi_refund_replay",
					amountCents: 20000,
					amountRefundedCents: 5000,
				}),
			);
		}

		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.refundedAmount).toBe(50);
		expect(await refundNotifications()).toHaveLength(1);

		// A second, larger refund does move — it is new money going back out.
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			refundedChargeEvent({
				eventId: "evt_replay_c",
				chargeId: "ch_refund_replay",
				paymentIntentId: "pi_refund_replay",
				amountCents: 20000,
				amountRefundedCents: 20000,
				refunds: [
					{ id: "re_ch_refund_replay", amount: 5000, status: "succeeded" },
					{ id: "re_replay_second", amount: 15000, status: "succeeded" },
				],
			}),
		);
		const after = await t.run((ctx) => ctx.db.get(paymentId));
		expect(after?.status).toBe("refunded");
		expect(after?.refundedAmount).toBe(200);
		expect(await refundNotifications()).toHaveLength(2);
	});

	it("checkout.session.completed happy path delegates to canonical paid cascade (FINDINGS M-1)", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_happy_1",
			paymentAmount: 100,
		});

		const event = buildStripeEvent({
			id: "evt_happy_1",
			type: "checkout.session.completed",
			account: "acct_test_webhook",
			data: {
				object: {
					id: "cs_happy_1",
					payment_intent: "pi_happy_1",
					amount_total: 10000,
					metadata: { publicToken: "tok_happy_1" },
				} as never,
			},
		});

		const res = await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);
		expect(res.duplicate).toBe(false);
		expect(res.orgFound).toBe(true);

		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.status).toBe("paid");
		expect(payment?.stripePaymentIntentId).toBe("pi_happy_1");
		// pendingCheckoutSession* clearing path runs even on a payment that
		// never had a pending session — should remain undefined.
		expect(payment?.pendingCheckoutSessionId).toBeUndefined();
	});

	it("amount mismatch is terminal: event marked processed, payment left unpaid", async () => {
		// Stripe redelivers the same event payload on retry, so a deterministic
		// amount discrepancy cannot self-heal. Throwing would burn ~70 retries.
		// markPaidFromWebhookInternal must log and ack instead.
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_retry_1",
			paymentAmount: 100,
		});

		const failingEvent = buildStripeEvent({
			id: "evt_w1_retry",
			type: "checkout.session.completed",
			account: "acct_test_webhook",
			data: {
				object: {
					id: "cs_w1_retry",
					payment_intent: "pi_w1_retry",
					// MISMATCH — payment is $100 (10000 cents); 9999 should not crash.
					amount_total: 9999,
					metadata: { publicToken: "tok_retry_1" },
				} as never,
			},
		});

		const res = await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(failingEvent),
		);
		expect(res).toEqual({ duplicate: false, orgFound: true });

		const allRows = await t.run((ctx) =>
			ctx.db.query("stripeWebhookEvents").collect(),
		);
		const row = allRows.find((r) => r.stripeEventId === "evt_w1_retry");
		expect(row?.status).toBe("processed");
		expect(row?.attemptCount).toBe(1);

		const payment = await t.run((ctx) => ctx.db.get(paymentId));
		expect(payment?.status).toBe("pending");
	});

	it("W-4: incrementCheckoutAttemptCounter is monotonic (keyed by paymentId); checkout.session.completed clears pending session fields", async () => {
		// The legacy /pay/checkout route is retired. incrementCheckoutAttemptCounter
		// now backs the portal PaymentIntent mint and is keyed by paymentId. The
		// checkout.session.completed webhook is kept for any in-flight legacy
		// session and still clears the pending-session cache on the row.
		const { orgId } = await seedConnectedOrg(t);
		const { paymentId } = await seedPayment(t, {
			orgId,
			publicToken: "tok_w4_1",
			paymentAmount: 75,
		});

		const attempt1 = await t.mutation(
			internal.payments.incrementCheckoutAttemptCounter,
			{ paymentId },
		);
		expect(attempt1).toBe(1);
		const attempt2 = await t.mutation(
			internal.payments.incrementCheckoutAttemptCounter,
			{ paymentId },
		);
		expect(attempt2).toBe(2);
		const counted = await t.run((ctx) => ctx.db.get(paymentId));
		expect(counted?.checkoutAttemptCounter).toBe(2);

		// Seed a pending Checkout Session directly — the persist mutation is retired
		// with the /pay route, but the webhook still clears these fields on a match.
		const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
		await t.run((ctx) =>
			ctx.db.patch(paymentId, {
				pendingCheckoutSessionId: "cs_test_w4abc1",
				pendingCheckoutSessionUrl: "https://checkout.stripe.com/cs_test_w4abc1",
				pendingCheckoutSessionExpiresAt: expiresAt,
			}),
		);

		// `markPaidFromWebhookInternal` clears the three pending fields when
		// session.id matches — confirm via a happy-path webhook event.
		const completedEvent = buildStripeEvent({
			id: "evt_w4_complete",
			type: "checkout.session.completed",
			account: "acct_test_webhook",
			data: {
				object: {
					id: "cs_test_w4abc1",
					payment_intent: "pi_w4_1",
					amount_total: 7500,
					metadata: { publicToken: "tok_w4_1" },
				} as never,
			},
		});
		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(completedEvent),
		);
		const cleared = await t.run((ctx) => ctx.db.get(paymentId));
		expect(cleared?.pendingCheckoutSessionId).toBeUndefined();
		expect(cleared?.pendingCheckoutSessionUrl).toBeUndefined();
		expect(cleared?.pendingCheckoutSessionExpiresAt).toBeUndefined();
	});

	// Plan 14.2.1-02 Wave 2 — five new Connect lifecycle webhook events.

	it("T-14.2.1-01: payout.paid emits payout_paid notification with dollars + arrival", async () => {
		const accountId = "acct_test_payout_paid";
		const { orgId } = await seedConnectedOrg(t, { accountId });

		const event = buildPayoutPaidEvent({
			accountId,
			payoutId: "po_test_t01",
			amount: 5000,
			currency: "usd",
			arrivalDate: 1778716800, // 2026-05-14 UTC
		});

		const result = await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);
		expect(result).toEqual({ duplicate: false, orgFound: true });

		const notifications = await t.run(async (ctx) =>
			ctx.db
				.query("notifications")
				.filter((q) => q.eq(q.field("orgId"), orgId))
				.collect(),
		);
		expect(notifications).toHaveLength(1);
		expect(notifications[0].notificationType).toBe("payout_paid");
		expect(notifications[0].priority).toBe("normal");
		expect(notifications[0].message).toMatch(/\$50\.00 USD/);
		expect(notifications[0].message).toMatch(/2026-05-14/);
	});

	it("T-14.2.1-02: payout.failed emits payout_failed high-priority notification with failure code/message", async () => {
		const accountId = "acct_test_payout_failed";
		const { orgId } = await seedConnectedOrg(t, { accountId });

		const event = buildPayoutFailedEvent({
			accountId,
			payoutId: "po_test_t02",
			amount: 2500,
			currency: "usd",
			failureCode: "insufficient_funds",
			failureMessage: "Bank rejected",
		});

		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);

		const notifications = await t.run(async (ctx) =>
			ctx.db
				.query("notifications")
				.filter((q) => q.eq(q.field("orgId"), orgId))
				.collect(),
		);
		expect(notifications).toHaveLength(1);
		expect(notifications[0].notificationType).toBe("payout_failed");
		expect(notifications[0].priority).toBe("high");
		expect(notifications[0].message).toMatch(
			/insufficient_funds: Bank rejected/,
		);
	});

	it("T-14.2.1-03: capability.updated card_payments active->inactive patches charges-enabled cache + emits capability_degraded", async () => {
		const accountId = "acct_test_t03";
		const { orgId } = await seedConnectedOrg(t, { accountId });
		await t.run((ctx) => ctx.db.patch(orgId, { stripeChargesEnabled: true }));

		const event = buildCapabilityUpdatedEvent({
			accountId,
			capabilityId: "card_payments",
			status: "inactive",
			currentlyDue: ["external_account"],
			disabledReason: "requirements.past_due",
		});

		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);

		const org = await t.run((ctx) => ctx.db.get(orgId));
		expect(org?.stripeChargesEnabled).toBe(false);
		expect(org?.stripeRequirementsDisabledReason).toBe("requirements.past_due");
		expect(org?.stripeRequirementsCurrentlyDue).toEqual(["external_account"]);

		const notifications = await t.run(async (ctx) =>
			ctx.db
				.query("notifications")
				.filter((q) => q.eq(q.field("orgId"), orgId))
				.collect(),
		);
		const degraded = notifications.filter(
			(n) => n.notificationType === "capability_degraded",
		);
		expect(degraded).toHaveLength(1);
		expect(degraded[0].priority).toBe("high");
		expect(degraded[0].message).toMatch(
			/Stripe charges have been disabled.*requirements\.past_due/,
		);
	});

	it("T-14.2.1-04: capability.updated inactive->active does NOT emit capability_degraded (gate, no-clobber)", async () => {
		const accountId = "acct_test_t04";
		const { orgId } = await seedConnectedOrg(t, { accountId });
		await t.run((ctx) =>
			ctx.db.patch(orgId, {
				stripeChargesEnabled: false,
				stripeRequirementsCurrentlyDue: ["existing_value"],
				stripeRequirementsDisabledReason: "existing_reason",
			}),
		);

		const event = buildCapabilityUpdatedEvent({
			accountId,
			capabilityId: "card_payments",
			status: "active",
			currentlyDue: [],
			disabledReason: null,
		});

		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);

		const org = await t.run((ctx) => ctx.db.get(orgId));
		expect(org?.stripeChargesEnabled).toBe(true);
		// No-clobber: requirement fields stay at their seeded values because
		// account.updated owns the canonical fuller snapshot.
		expect(org?.stripeRequirementsCurrentlyDue).toEqual(["existing_value"]);
		expect(org?.stripeRequirementsDisabledReason).toBe("existing_reason");

		const notifications = await t.run(async (ctx) =>
			ctx.db
				.query("notifications")
				.filter((q) => q.eq(q.field("orgId"), orgId))
				.collect(),
		);
		const degraded = notifications.filter(
			(n) => n.notificationType === "capability_degraded",
		);
		expect(degraded).toHaveLength(0);
	});

	it("T-14.2.1-05: account.external_account.created bank_account -> persists last4/bankName + emits bank_account_changed", async () => {
		const accountId = "acct_test_t05";
		const { orgId } = await seedConnectedOrg(t, { accountId });

		const before = Date.now();
		const event = buildExternalAccountCreatedEvent({
			accountId,
			object: "bank_account",
			last4: "0002",
			bankName: "STRIPE TEST BANK",
			currency: "usd",
		});

		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);

		const org = await t.run((ctx) => ctx.db.get(orgId));
		expect(org?.stripeExternalAccountLast4).toBe("0002");
		expect(org?.stripeExternalAccountBankName).toBe("STRIPE TEST BANK");
		expect(org?.stripeExternalAccountUpdatedAt).toBeGreaterThanOrEqual(before);

		const notifications = await t.run(async (ctx) =>
			ctx.db
				.query("notifications")
				.filter((q) => q.eq(q.field("orgId"), orgId))
				.collect(),
		);
		const bankNotifs = notifications.filter(
			(n) => n.notificationType === "bank_account_changed",
		);
		expect(bankNotifs).toHaveLength(1);
		expect(bankNotifs[0].priority).toBe("normal");
	});

	it("T-14.2.1-06: account.external_account.updated overwrites prior last4/bankName (idempotent)", async () => {
		const accountId = "acct_test_t06";
		const { orgId } = await seedConnectedOrg(t, { accountId });
		await t.run((ctx) =>
			ctx.db.patch(orgId, {
				stripeExternalAccountLast4: "0002",
				stripeExternalAccountBankName: "OLD",
				stripeExternalAccountUpdatedAt: 1700000000000,
			}),
		);

		const event = buildExternalAccountUpdatedEvent({
			accountId,
			last4: "9999",
			bankName: "NEW",
			currency: "usd",
		});

		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);

		const org = await t.run((ctx) => ctx.db.get(orgId));
		expect(org?.stripeExternalAccountLast4).toBe("9999");
		expect(org?.stripeExternalAccountBankName).toBe("NEW");
	});

	it("T-14.2.1-07: account.external_account.created card -> no-op + log (discrimination negative)", async () => {
		const accountId = "acct_test_t07";
		const { orgId } = await seedConnectedOrg(t, { accountId });
		await t.run((ctx) =>
			ctx.db.patch(orgId, {
				stripeExternalAccountLast4: "0002",
				stripeExternalAccountBankName: "EXISTING BANK",
			}),
		);

		const event = buildExternalAccountCreatedEvent({
			accountId,
			object: "card",
			last4: "4242",
		});

		const result = await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);
		expect(result).toEqual({ duplicate: false, orgFound: true });

		const org = await t.run((ctx) => ctx.db.get(orgId));
		// Bank-account fields unchanged — card events must never touch them.
		expect(org?.stripeExternalAccountLast4).toBe("0002");
		expect(org?.stripeExternalAccountBankName).toBe("EXISTING BANK");

		const notifications = await t.run(async (ctx) =>
			ctx.db
				.query("notifications")
				.filter((q) => q.eq(q.field("orgId"), orgId))
				.collect(),
		);
		const bankNotifs = notifications.filter(
			(n) => n.notificationType === "bank_account_changed",
		);
		expect(bankNotifs).toHaveLength(0);
	});

	it("capability.updated transfers inactive leaves stripePayoutsEnabled untouched", async () => {
		const accountId = "acct_test_t09";
		const { orgId } = await seedConnectedOrg(t, { accountId });
		await t.run((ctx) =>
			ctx.db.patch(orgId, {
				stripeChargesEnabled: true,
				stripePayoutsEnabled: true,
			}),
		);

		const event = buildCapabilityUpdatedEvent({
			accountId,
			capabilityId: "transfers",
			status: "inactive",
			currentlyDue: ["external_account"],
			disabledReason: "requirements.past_due",
		});

		await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);

		// Payout readiness follows account.updated's payouts_enabled, not the
		// transfers capability; a transfers event must not flip either cache.
		const org = await t.run((ctx) => ctx.db.get(orgId));
		expect(org?.stripePayoutsEnabled).toBe(true);
		expect(org?.stripeChargesEnabled).toBe(true);

		const notifications = await t.run(async (ctx) =>
			ctx.db
				.query("notifications")
				.filter((q) => q.eq(q.field("orgId"), orgId))
				.collect(),
		);
		expect(
			notifications.filter((n) => n.notificationType === "capability_degraded"),
		).toHaveLength(0);
	});

	it("T-14.2.1-10: capability.updated with null event.account resolves org via data.object.account fallback (L-3 extension)", async () => {
		const accountId = "acct_test_l3";
		const { orgId } = await seedConnectedOrg(t, { accountId });
		await t.run((ctx) => ctx.db.patch(orgId, { stripeChargesEnabled: true }));

		const event = buildCapabilityUpdatedEvent({
			accountId,
			capabilityId: "card_payments",
			status: "inactive",
			currentlyDue: ["external_account"],
			disabledReason: "requirements.past_due",
			nullEventAccount: true,
		});
		// Sanity check on the fixture: event.account must be null for this test.
		expect(event.account).toBeNull();

		const result = await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);
		expect(result).toEqual({ duplicate: false, orgFound: true });

		const org = await t.run((ctx) => ctx.db.get(orgId));
		expect(org?.stripeChargesEnabled).toBe(false);
	});
});

/**
 * Regression tests for PRD-public-surface-security §4.
 *
 * PUB-34 — legacy invoice-flow Checkout Sessions must be confirmed server-side
 * (they were silently no-oped against the payments table and acked, leaving the
 * customer's money captured but the invoice unpaid forever), and a genuine
 * lookup miss must be RETRYABLE (event marked failed), not "processed".
 */
describe("PUB-34 public-surface security regression", () => {
	let t: ReturnType<typeof convexTest>;

	beforeEach(() => {
		t = setupConvexTest();
	});

	async function seedLegacyInvoice(
		tt: ReturnType<typeof convexTest>,
		args: { orgId: Id<"organizations">; publicToken: string; total: number },
	) {
		return await tt.run(async (ctx) => {
			const clientId = await ctx.db.insert("clients", {
				orgId: args.orgId,
				companyName: "Legacy Invoice Client",
				status: "lead",
			});
			const invoiceId = await ctx.db.insert("invoices", {
				orgId: args.orgId,
				clientId,
				invoiceNumber: "INV-LEGACY-1",
				status: "sent",
				subtotal: args.total,
				total: args.total,
				issuedDate: Date.now(),
				dueDate: Date.now() + 86400000,
				publicToken: args.publicToken,
			});
			return { clientId, invoiceId };
		});
	}

	it("PUB-34: legacy invoice-flow checkout.session.completed marks the invoice paid", async () => {
		const { orgId } = await seedConnectedOrg(t);
		const invToken = "tok_legacy_inv_paid";
		const { invoiceId } = await seedLegacyInvoice(t, {
			orgId,
			publicToken: invToken,
			total: 100,
		});

		const event = buildStripeEvent({
			id: "evt_legacy_inv_paid",
			type: "checkout.session.completed",
			account: "acct_test_webhook",
			data: {
				object: {
					id: "cs_legacy_inv_paid",
					payment_intent: "pi_legacy_inv_paid",
					amount_total: 10000,
					metadata: { flow: "invoice", publicToken: invToken },
				} as never,
			},
		});

		const res = await t.action(
			internal.stripeWebhookActions.handleEvent,
			buildHandleEventArgs(event),
		);
		expect(res).toEqual({ duplicate: false, orgFound: true });

		const invoice = await t.run((ctx) => ctx.db.get(invoiceId));
		expect(invoice?.status).toBe("paid");
		expect(invoice?.stripePaymentIntentId).toBe("pi_legacy_inv_paid");
		expect(invoice?.paidAt).toBeGreaterThan(0);

		const rows = await t.run((ctx) =>
			ctx.db.query("stripeWebhookEvents").collect(),
		);
		expect(
			rows.find((r) => r.stripeEventId === "evt_legacy_inv_paid")?.status,
		).toBe("processed");
	});

	it("PUB-34: invoice-flow session with no matching invoice is retryable (event failed, not processed)", async () => {
		await seedConnectedOrg(t);

		const event = buildStripeEvent({
			id: "evt_legacy_inv_miss",
			type: "checkout.session.completed",
			account: "acct_test_webhook",
			data: {
				object: {
					id: "cs_legacy_inv_miss",
					payment_intent: "pi_legacy_inv_miss",
					amount_total: 10000,
					metadata: { flow: "invoice", publicToken: "tok_no_such_invoice" },
				} as never,
			},
		});

		await expect(
			t.action(
				internal.stripeWebhookActions.handleEvent,
				buildHandleEventArgs(event),
			),
		).rejects.toThrow();

		const rows = await t.run((ctx) =>
			ctx.db.query("stripeWebhookEvents").collect(),
		);
		expect(
			rows.find((r) => r.stripeEventId === "evt_legacy_inv_miss")?.status,
		).toBe("failed");
	});

	it("PUB-34: payment-flow session with no matching payment is retryable (not silently acked)", async () => {
		await seedConnectedOrg(t);

		const event = buildStripeEvent({
			id: "evt_pay_miss",
			type: "checkout.session.completed",
			account: "acct_test_webhook",
			data: {
				object: {
					id: "cs_pay_miss",
					payment_intent: "pi_pay_miss",
					amount_total: 10000,
					metadata: { flow: "payment", publicToken: "tok_no_such_payment" },
				} as never,
			},
		});

		await expect(
			t.action(
				internal.stripeWebhookActions.handleEvent,
				buildHandleEventArgs(event),
			),
		).rejects.toThrow();

		const rows = await t.run((ctx) =>
			ctx.db.query("stripeWebhookEvents").collect(),
		);
		expect(rows.find((r) => r.stripeEventId === "evt_pay_miss")?.status).toBe(
			"failed",
		);
	});
});
