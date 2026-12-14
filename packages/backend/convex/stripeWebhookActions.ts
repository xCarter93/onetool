import { v } from "convex/values";
import type Stripe from "stripe";
import StripeImport from "stripe";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { centsToDollars } from "./lib/money";
import { createStripeSdkClient } from "./lib/stripeSdk";

const CAPABILITY_STATUSES = [
	"active",
	"inactive",
	"pending",
	"unrequested",
] as const;
type CapabilityStatus = (typeof CAPABILITY_STATUSES)[number];

function knownCapabilityStatus(status: string): CapabilityStatus | null {
	return (CAPABILITY_STATUSES as readonly string[]).includes(status)
		? (status as CapabilityStatus)
		: null;
}

type StripeClient = InstanceType<typeof StripeImport>;
// Test seam: tests pass a mock via runHandleEvent; production resolves at call-time.
function defaultStripeClientFactory(): StripeClient {
	return createStripeSdkClient();
}

// Test-override seam (REVIEWS ISSUE-7): tests assign a mock here before
// invoking handleEvent so charges.retrieve never hits the network.
let stripeClientOverride: StripeClient | null = null;
export function __setStripeClientForTests(client: StripeClient | null): void {
	stripeClientOverride = client;
}
function getStripeClient(): StripeClient {
	return stripeClientOverride ?? defaultStripeClientFactory();
}

/**
 * Dispatch verified Stripe Connect webhook events.
 * Throws after failure bookkeeping so the HTTP route returns 5xx and Stripe retries.
 */
export const handleEvent = internalAction({
	args: {
		eventId: v.string(),
		eventType: v.string(),
		account: v.union(v.string(), v.null()),
		created: v.number(),
		data: v.any(),
	},
	returns: v.object({
		duplicate: v.boolean(),
		orgFound: v.optional(v.boolean()),
	}),
	handler: async (ctx, args) => {
		// Atomically dedupe processed events and retry failed/stuck ones.
		const { proceed, eventDocId, inProgress } = await ctx.runMutation(
			internal.stripeWebhookEvents.startProcessingEvent,
			{
				stripeEventId: args.eventId,
				eventType: args.eventType,
				accountId: args.account ?? undefined,
				receivedAt: Date.now(),
			},
		);
		// A 200 here would end Stripe's retries while the first attempt may still
		// fail; a 5xx makes Stripe come back after the lease has settled.
		if (inProgress) {
			throw new Error(
				`Stripe event ${args.eventId} is already being processed`,
			);
		}
		if (!proceed) return { duplicate: true };

		// Set when the event is parked for replay instead of being acked.
		let parked = false;

		try {
			// Some account/capability events carry the account id in the object body.
			let resolvedAccount: string | null = args.account;
			if (
				!resolvedAccount &&
				args.eventType === "capability.updated" &&
				typeof args.data?.object?.account === "string"
			) {
				resolvedAccount = args.data.object.account;
			} else if (
				!resolvedAccount &&
				args.eventType === "account.updated" &&
				typeof args.data?.object?.id === "string"
			) {
				resolvedAccount = args.data.object.id;
			}

			const org = resolvedAccount
				? await ctx.runQuery(
						internal.organizations.getByStripeConnectAccountIdInternal,
						{ accountId: resolvedAccount },
					)
				: null;

			if (!org && resolvedAccount) {
				console.warn(
					`Stripe event ${args.eventId} (${args.eventType}) for unknown account ${resolvedAccount}`,
				);
				// Unknown account is terminal: mark processed so we don't retry endlessly.
				await ctx.runMutation(internal.stripeWebhookEvents.markEventProcessed, {
					eventDocId: eventDocId!,
				});
				return { duplicate: false, orgFound: false };
			}

			// Events without an account context (e.g. Stripe dashboard test pings) can't
			// be dispatched to a tenant; mark processed to avoid infinite retry storms.
			if (!resolvedAccount) {
				console.warn(
					`Stripe event ${args.eventId} (${args.eventType}) has no account context; skipping`,
				);
				await ctx.runMutation(internal.stripeWebhookEvents.markEventProcessed, {
					eventDocId: eventDocId!,
				});
				return { duplicate: false, orgFound: false };
			}

			const recordChargeRefunds = async (
				chargeId: string,
				piId: string,
				listed?: Stripe.Refund[],
			) => {
				// The charge's refund list is not expanded on current API versions,
				// so fetch it when absent; totals are derived per refund id.
				const refunds =
					listed ??
					(await getStripeClient()
						.refunds.list(
							{ charge: chargeId, limit: 100 },
							{ stripeAccount: org!.stripeConnectAccountId },
						)
						.autoPagingToArray({ limit: 1000 }));
				const snapshot = {
					refundedAt: Date.now(),
					refunds: refunds.map((r) => ({
						id: r.id,
						amountCents: r.amount,
						status: r.status ?? "succeeded",
					})),
				};
				const { unresolved } = await ctx.runMutation(
					internal.payments.markRefundedFromWebhookInternal,
					{ orgId: org!._id, paymentIntentId: piId, ...snapshot },
				);
				if (unresolved) {
					// The intent has not succeeded here yet; the paid cascade
					// replays this once it does.
					await ctx.runMutation(
						internal.stripeWebhookEvents.markEventUnresolved,
						{
							eventDocId: eventDocId!,
							paymentIntentId: piId,
							payload: snapshot,
						},
					);
					parked = true;
				}
			};

			const revertRefund = async (refund: Stripe.Refund, canceled: boolean) => {
				const refundPiId =
					typeof refund.payment_intent === "string"
						? refund.payment_intent
						: refund.payment_intent?.id;
				const refundChargeId =
					typeof refund.charge === "string" ? refund.charge : refund.charge?.id;
				if (!refundPiId || !refundChargeId) {
					console.warn(
						`${args.eventType} missing payment_intent or charge for refund ${refund.id}`,
					);
					return;
				}
				// Ask Stripe what is still refunded rather than subtracting this
				// refund's amount: the failed one may never have been recorded here,
				// and the subtraction would then come out of an unrelated refund.
				// A throw here returns 5xx and Stripe retries, which beats guessing.
				const stripe = getStripeClient();
				const refunds = await stripe.refunds
					.list(
						{ charge: refundChargeId, limit: 100 },
						{ stripeAccount: org!.stripeConnectAccountId },
					)
					.autoPagingToArray({ limit: 1000 });
				const netRefundedAmountCents = refunds
					.filter((r) => r.status !== "failed" && r.status !== "canceled")
					.reduce((sum, r) => sum + r.amount, 0);
				await ctx.runMutation(
					internal.payments.revertFailedRefundFromWebhookInternal,
					{
						orgId: org!._id,
						paymentIntentId: refundPiId,
						refundId: refund.id,
						netRefundedAmountCents,
						failureReason: refund.failure_reason ?? undefined,
						canceled,
					},
				);
			};

			switch (args.eventType) {
				case "checkout.session.completed": {
					const session = args.data.object as Stripe.Checkout.Session;
					const paymentIntentId =
						typeof session.payment_intent === "string"
							? session.payment_intent
							: (session.payment_intent?.id ?? null);
					// PUB-34: route by the flow discriminator stamped at session
					// creation. Legacy invoice-flow sessions resolve against the
					// invoices table; installment payments against the payments
					// table. Absent flow (in-flight legacy sessions) defaults to
					// the payments path, its prior behavior.
					const flow =
						typeof session.metadata?.flow === "string"
							? session.metadata.flow
							: undefined;
					if (flow === "invoice") {
						await ctx.runMutation(
							internal.invoices.markInvoicePaidFromWebhookInternal,
							{
								orgId: org!._id,
								sessionId: session.id,
								amountTotal: session.amount_total ?? 0,
								metadata: session.metadata ?? {},
								paymentIntentId,
							},
						);
					} else {
						await ctx.runMutation(
							internal.payments.markPaidFromWebhookInternal,
							{
								orgId: org!._id,
								sessionId: session.id,
								amountTotal: session.amount_total ?? 0,
								metadata: session.metadata ?? {},
								paymentIntentId,
							},
						);
					}
					break;
				}
				case "payment_intent.payment_failed": {
					const pi = args.data.object as Stripe.PaymentIntent;
					// Best-effort lookup; failed pre-confirm attempts may not have a payment row yet.
					const payment = await ctx.runQuery(
						internal.payments.getByPaymentIntentIdInternal,
						{ orgId: org!._id, paymentIntentId: pi.id },
					);
					await ctx.runMutation(
						internal.notifications.createWebhookNotificationInternal,
						{
							orgId: org!._id,
							type: "payment_failed",
							paymentId: payment?._id,
							priority: "normal",
							message:
								`Payment failed for payment_intent ${pi.id}: ` +
								(pi.last_payment_error?.message ?? "Unknown error"),
						},
					);
					break;
				}
				case "payment_intent.succeeded": {
					const pi = args.data.object as Stripe.PaymentIntent;
					const chargeId =
						typeof pi.latest_charge === "string"
							? pi.latest_charge
							: pi.latest_charge?.id;
					let cardBrand: string | undefined;
					let cardLast4: string | undefined;
					let stripeReceiptUrl: string | undefined;
					if (chargeId && org?.stripeConnectAccountId) {
						// Receipt metadata is decorative — never let a charges.retrieve
						// failure (rate limit, network blip, stale connect account)
						// block the markPaid mutation below. Log and proceed without it.
						try {
							const stripe = getStripeClient();
							const charge = await stripe.charges.retrieve(
								chargeId,
								undefined,
								{ stripeAccount: org.stripeConnectAccountId },
							);
							cardBrand =
								charge.payment_method_details?.card?.brand ?? undefined;
							cardLast4 =
								charge.payment_method_details?.card?.last4 ?? undefined;
							stripeReceiptUrl = charge.receipt_url ?? undefined;
						} catch (err) {
							console.error(
								`payment_intent.succeeded: charges.retrieve failed for charge=${chargeId} ` +
									`acct=${org.stripeConnectAccountId} pi=${pi.id}. ` +
									`Marking paid without receipt metadata. Error: ${
										err instanceof Error ? err.message : String(err)
									}`,
							);
						}
					}
					await ctx.runMutation(
						internal.payments.markPaidFromPaymentIntentWebhookInternal,
						{
							orgId: org!._id,
							paymentIntentId: pi.id,
							amountReceived: pi.amount_received,
							metadata: pi.metadata ?? {},
							cardBrand,
							cardLast4,
							stripeReceiptUrl,
						},
					);
					break;
				}
				case "charge.refunded": {
					const charge = args.data.object as Stripe.Charge;
					const piId =
						typeof charge.payment_intent === "string"
							? charge.payment_intent
							: charge.payment_intent?.id;
					if (!piId) {
						console.warn(
							`charge.refunded missing payment_intent for charge ${charge.id}`,
						);
						break;
					}
					// A truncated embedded list would under-report; fall through to the
					// paged fetch instead.
					await recordChargeRefunds(
						charge.id,
						piId,
						charge.refunds && !charge.refunds.has_more
							? charge.refunds.data
							: undefined,
					);
					break;
				}
				case "charge.dispute.created": {
					const dispute = args.data.object as Stripe.Dispute;
					const piId =
						typeof dispute.payment_intent === "string"
							? dispute.payment_intent
							: dispute.payment_intent?.id;
					if (!piId) {
						console.warn(
							`charge.dispute.created missing payment_intent for dispute ${dispute.id}`,
						);
						break;
					}
					await ctx.runMutation(
						internal.payments.flagDisputedFromWebhookInternal,
						{
							orgId: org!._id,
							paymentIntentId: piId,
							disputeId: dispute.id,
							disputeStatus: dispute.status,
							evidenceDueBy: dispute.evidence_details?.due_by
								? dispute.evidence_details.due_by * 1000
								: undefined,
						},
					);
					break;
				}
				case "charge.dispute.updated":
				case "charge.dispute.closed": {
					const dispute = args.data.object as Stripe.Dispute;
					const piId =
						typeof dispute.payment_intent === "string"
							? dispute.payment_intent
							: dispute.payment_intent?.id;
					if (!piId) {
						console.warn(
							`${args.eventType} missing payment_intent for dispute ${dispute.id}`,
						);
						break;
					}
					await ctx.runMutation(
						internal.payments.syncDisputeFromWebhookInternal,
						{
							orgId: org!._id,
							paymentIntentId: piId,
							disputeId: dispute.id,
							disputeStatus: dispute.status,
							closed: args.eventType === "charge.dispute.closed",
							resolvedAt: args.created * 1000,
							evidenceDueBy: dispute.evidence_details?.due_by
								? dispute.evidence_details.due_by * 1000
								: undefined,
						},
					);
					break;
				}
				// Only reversals need compensation; increases arrive via
				// charge.refunded. charge.refund.updated is deprecated but still
				// emitted for charge-backed refunds.
				case "refund.updated":
				case "charge.refund.updated": {
					const refund = args.data.object as Stripe.Refund;
					if (refund.status === "succeeded") {
						// A pending (bank) refund settling; charge.refunded already fired
						// at creation, so this is the only signal it went through.
						const piId =
							typeof refund.payment_intent === "string"
								? refund.payment_intent
								: refund.payment_intent?.id;
						const chargeId =
							typeof refund.charge === "string"
								? refund.charge
								: refund.charge?.id;
						if (piId && chargeId) await recordChargeRefunds(chargeId, piId);
						break;
					}
					if (refund.status !== "failed" && refund.status !== "canceled") {
						break;
					}
					await revertRefund(refund, refund.status === "canceled");
					break;
				}
				case "refund.failed": {
					await revertRefund(args.data.object as Stripe.Refund, false);
					break;
				}
				case "checkout.session.expired": {
					const session = args.data.object as Stripe.Checkout.Session;
					await ctx.runMutation(
						internal.payments.clearExpiredCheckoutSessionInternal,
						{
							orgId: org!._id,
							sessionId: session.id,
						},
					);
					break;
				}
				case "account.application.deauthorized": {
					await ctx.runMutation(
						internal.organizations.markStripeConnectDeauthorizedInternal,
						{
							orgId: org!._id,
							eventCreatedSec: args.created,
						},
					);
					break;
				}
				case "account.updated": {
					const account = args.data.object as Stripe.Account;
					await ctx.runMutation(
						internal.organizations.updateStripeConnectStatusInternal,
						{
							orgId: org!._id,
							chargesEnabled: account.charges_enabled,
							payoutsEnabled: account.payouts_enabled,
							detailsSubmitted: account.details_submitted,
							requirementsCurrentlyDue:
								account.requirements?.currently_due ?? [],
							requirementsDisabledReason:
								account.requirements?.disabled_reason ?? undefined,
							eventCreatedSec: args.created,
						},
					);
					break;
				}
				case "payout.paid": {
					const payout = args.data.object as Stripe.Payout;
					const dollars = centsToDollars(payout.amount).toFixed(2);
					const arrival = new Date(payout.arrival_date * 1000)
						.toISOString()
						.slice(0, 10);
					await ctx.runMutation(
						internal.notifications.createWebhookNotificationInternal,
						{
							orgId: org!._id,
							type: "payout_paid",
							priority: "normal",
							message: `Payout of $${dollars} ${payout.currency.toUpperCase()} arrives ${arrival}.`,
						},
					);
					break;
				}
				case "payout.failed": {
					const payout = args.data.object as Stripe.Payout;
					const dollars = centsToDollars(payout.amount).toFixed(2);
					const reason = payout.failure_code
						? `${payout.failure_code}: ${payout.failure_message ?? "no message"}`
						: "Unknown reason";
					await ctx.runMutation(
						internal.notifications.createWebhookNotificationInternal,
						{
							orgId: org!._id,
							type: "payout_failed",
							priority: "high",
							message: `Payout of $${dollars} ${payout.currency.toUpperCase()} failed. ${reason}`,
						},
					);
					break;
				}
				case "capability.updated": {
					const capability = args.data.object as Stripe.Capability;
					const status = knownCapabilityStatus(capability.status);
					if (!status) {
						// Newer API versions can add statuses; account.updated still refreshes the cache.
						console.warn(
							`capability.updated ${capability.id}: unknown status ${capability.status}; skipped`,
						);
						break;
					}
					await ctx.runMutation(
						internal.organizations.updateStripeCapabilityInternal,
						{
							orgId: org!._id,
							capabilityId: capability.id,
							status,
							requirementsCurrentlyDue:
								capability.requirements?.currently_due ?? [],
							requirementsDisabledReason:
								capability.requirements?.disabled_reason ?? undefined,
							eventCreatedSec: args.created,
						},
					);
					break;
				}
				case "account.external_account.created":
				case "account.external_account.updated": {
					const obj = args.data.object as Stripe.BankAccount | Stripe.Card;
					if (obj.object !== "bank_account") {
						console.log(
							`Stripe webhook: ignoring external_account event for non-bank object (${obj.object}) on ${args.eventId}`,
						);
						break;
					}
					const bank = obj as Stripe.BankAccount;
					await ctx.runMutation(
						internal.organizations.updateExternalAccountFingerprintInternal,
						{
							orgId: org!._id,
							last4: bank.last4,
							bankName: bank.bank_name ?? null,
							updatedAt: Date.now(),
						},
					);
					await ctx.runMutation(
						internal.notifications.createWebhookNotificationInternal,
						{
							orgId: org!._id,
							type: "bank_account_changed",
							priority: "normal",
							message: `Payout bank account updated: ${bank.bank_name ?? "Bank"} ****${bank.last4} (${bank.currency.toUpperCase()}).`,
						},
					);
					break;
				}
				default:
					console.log(`Stripe webhook: unhandled event type ${args.eventType}`);
			}

			if (!parked) {
				await ctx.runMutation(internal.stripeWebhookEvents.markEventProcessed, {
					eventDocId: eventDocId!,
				});
			}
			return { duplicate: false, orgFound: true };
		} catch (err) {
			// Keep failure bookkeeping separate from Stripe's retry signal.
			await ctx.runMutation(internal.stripeWebhookEvents.markEventFailed, {
				eventDocId: eventDocId!,
				failureReason: err instanceof Error ? err.message : "unknown",
			});
			throw err;
		}
	},
});
