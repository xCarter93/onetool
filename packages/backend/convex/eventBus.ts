import { v } from "convex/values";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import { internalQuery, MutationCtx } from "./_generated/server";
import { systemMutation } from "./lib/factories";
import {
	createdEvent,
	statusChangeEvent,
	trackServerEvent,
	trackServerException,
} from "./lib/posthog";
import { internalMutation } from "./lib/triggers";
import {
	type TriggerableObjectType,
	triggerableObjectTypeValidator,
} from "./lib/workflowTypes";

/**
 * Emitters accept any MutationCtx; when called from a userMutation the
 * enriched ctx carries the acting user, which is threaded into the event so
 * automations can resolve user.* globals on event-triggered runs.
 */
type EmitterCtx = MutationCtx & { user?: { _id: Id<"users"> } };

/**
 * Cascade context from the automation executor. Rides in event metadata so
 * the recursion guard survives — before this param existed the executor had
 * to hand-roll domainEvents inserts (and silently lost the analytics call).
 */
export type CascadeContext = {
	executionChain: Id<"workflowAutomations">[];
	recursionDepth: number;
};

function emitterMetadata(
	ctx: EmitterCtx,
	cascade?: CascadeContext,
): Record<string, unknown> | undefined {
	if (!ctx.user && !cascade) return undefined;
	return {
		...(ctx.user ? { actorUserId: ctx.user._id } : {}),
		...(cascade ? { ...cascade, isCascade: true } : {}),
	};
}

/**
 * Event Bus - Event-Driven Architecture for Convex
 *
 * This module implements an event-driven architecture pattern that:
 * 1. Decouples event producers from consumers
 * 2. Enables event sourcing and replayability
 * 3. Provides reliable event processing with retries
 * 4. Supports multiple subscribers per event type
 *
 * Based on: https://stack.convex.dev/event-driven-programming
 */

// Event type constants
export const EVENT_TYPES = {
	// Entity status change events
	ENTITY_STATUS_CHANGED: "entity.status_changed",
	// Entity lifecycle events
	ENTITY_RECORD_CREATED: "entity.record_created",
	ENTITY_RECORD_UPDATED: "entity.record_updated",
	// Automation events
	AUTOMATION_TRIGGERED: "automation.triggered",
	AUTOMATION_COMPLETED: "automation.completed",
	AUTOMATION_FAILED: "automation.failed",
} as const;

// Configuration
const MAX_RETRY_ATTEMPTS = 3;
const RETRY_DELAY_MS = 5000; // 5 seconds
const BATCH_SIZE = 50; // Events to process per batch
const PER_ORG_BATCH = 10; // Fairness cap: max events one org gets from a batch's round-robin share
const ORG_DISCOVERY_LIMIT = 32; // Max distinct-org index probes per batch
const FIFO_RESERVE = 10; // Batch share always filled globally-oldest-first
const CLAIM_TTL_MS = 30_000; // Lease expiry bounds how long a dropped wake can gate dispatch

/**
 * Single-flight claim over processEvents scheduling. Every event
 * insert used to schedule its own processEvents invocation — under a burst
 * that's hundreds of concurrent invocations racing over the same pending
 * set, causing OCC retries on the "processing" patch. This collapses a
 * burst of emits into (at most) one live scheduled wake, via a singleton
 * TTL-leased claim doc.
 *
 * Correctness: Convex serializable transactions make the lost-wakeup race
 * benign. An emit that runs concurrently with processEvents either
 * serializes before processEvents' final backlog check (its event is seen
 * and folded into the already-scheduled rechain) or after processEvents'
 * claim release (scheduledUntil back to 0), in which case this emit sees a
 * released claim and schedules a fresh wake itself.
 */
export async function scheduleEventProcessing(ctx: MutationCtx): Promise<void> {
	// Skip the scheduler hop under Vitest — see emitStatusChangeEvent's
	// original comment: the scheduled mutation would fire after the test's
	// parent transaction has ended, surfacing as unhandled "Write outside of
	// transaction" rejections even though every assertion passes.
	if (process.env.VITEST) {
		return;
	}

	const row = await ctx.db.query("eventDispatchState").first();

	if (row && row.scheduledUntil > Date.now()) {
		// A live wake already exists; ride it instead of scheduling another.
		return;
	}

	if (row) {
		await ctx.db.patch(row._id, { scheduledUntil: Date.now() + CLAIM_TTL_MS });
	} else {
		await ctx.db.insert("eventDispatchState", {
			scheduledUntil: Date.now() + CLAIM_TTL_MS,
		});
	}
	await ctx.scheduler.runAfter(0, internal.eventBus.processEvents, {});
}

/**
 * The entity types that emit domain events. Derived from AutomationObjectType
 * so the two enums can't drift — but fetch-only line items are excluded rather
 * than aliased in: they never emit events (their parent quote/invoice does),
 * and a bare alias would silently make emitStatusChangeEvent(…, "quote_line_item")
 * type-check.
 */
type EntityType = TriggerableObjectType;

/**
 * Publish an event to the event bus
 * This is the main entry point for event producers
 */
export const publishEvent = systemMutation({
	args: {
		eventType: v.string(),
		eventSource: v.string(),
		payload: v.object({
			entityType: triggerableObjectTypeValidator,
			entityId: v.string(),
			field: v.optional(v.string()),
			oldValue: v.optional(v.any()),
			newValue: v.optional(v.any()),
			metadata: v.optional(v.any()),
		}),
		// Optional correlation/causation for event tracing
		correlationId: v.optional(v.string()),
		causationId: v.optional(v.string()),
	},
	handler: async (ctx, args) => {
		const eventId = await ctx.db.insert("domainEvents", {
			orgId: ctx.orgId,
			eventType: args.eventType,
			eventSource: args.eventSource,
			payload: args.payload,
			status: "pending",
			correlationId: args.correlationId,
			causationId: args.causationId,
			createdAt: Date.now(),
			attemptCount: 0,
		});

		// Claim (or ride) a single scheduled processEvents wake.
		await scheduleEventProcessing(ctx);

		return eventId;
	},
});

/**
 * Helper function to publish status change events from mutations
 * Use this in your entity update mutations
 */
export async function emitStatusChangeEvent(
	ctx: EmitterCtx,
	orgId: Id<"organizations">,
	entityType: EntityType,
	entityId: string,
	oldStatus: string,
	newStatus: string,
	source: string,
	correlationId?: string,
	cascade?: CascadeContext,
): Promise<Id<"domainEvents">> {
	const eventId = await ctx.db.insert("domainEvents", {
		orgId,
		eventType: EVENT_TYPES.ENTITY_STATUS_CHANGED,
		eventSource: source,
		payload: {
			entityType,
			entityId,
			field: "status",
			oldValue: oldStatus,
			newValue: newStatus,
			metadata: emitterMetadata(ctx, cascade),
		},
		status: "pending",
		correlationId: correlationId || `${entityType}-${entityId}-${Date.now()}`,
		createdAt: Date.now(),
		attemptCount: 0,
	});

	const analyticsEvent = statusChangeEvent(entityType, newStatus);
	if (analyticsEvent) {
		await trackServerEvent(ctx, {
			event: analyticsEvent,
			orgId,
			actorUserId: ctx.user?._id,
			properties: {
				entity_id: entityId,
				entity_type: entityType,
				status: newStatus,
			},
		});
	}

	// Claim (or ride) a single scheduled processEvents wake.
	await scheduleEventProcessing(ctx);

	return eventId;
}

/**
 * Helper function to publish record-created events from create mutations
 */
export async function emitRecordCreatedEvent(
	ctx: EmitterCtx,
	orgId: Id<"organizations">,
	entityType: EntityType,
	entityId: string,
	source: string,
	correlationId?: string,
	cascade?: CascadeContext,
): Promise<Id<"domainEvents">> {
	const eventId = await ctx.db.insert("domainEvents", {
		orgId,
		eventType: EVENT_TYPES.ENTITY_RECORD_CREATED,
		eventSource: source,
		payload: {
			entityType,
			entityId,
			metadata: emitterMetadata(ctx, cascade),
		},
		status: "pending",
		correlationId: correlationId || `${entityType}-${entityId}-${Date.now()}`,
		createdAt: Date.now(),
		attemptCount: 0,
	});

	const analyticsEvent = createdEvent(entityType);
	if (analyticsEvent) {
		await trackServerEvent(ctx, {
			event: analyticsEvent,
			orgId,
			actorUserId: ctx.user?._id,
			properties: { entity_id: entityId, entity_type: entityType },
		});
	}

	// Claim (or ride) a single scheduled processEvents wake.
	await scheduleEventProcessing(ctx);

	return eventId;
}

/**
 * Helper function to publish record-updated events from update mutations
 * changedFields lists the patch keys actually applied.
 */
export async function emitRecordUpdatedEvent(
	ctx: EmitterCtx,
	orgId: Id<"organizations">,
	entityType: EntityType,
	entityId: string,
	changedFields: string[],
	source: string,
	correlationId?: string,
	opts?: {
		cascade?: CascadeContext;
		/** When exactly one field changed, surfaces it at payload top-level so field-scoped triggers can match. */
		singleChange?: { field: string; oldValue?: unknown; newValue?: unknown };
	},
): Promise<Id<"domainEvents">> {
	const eventId = await ctx.db.insert("domainEvents", {
		orgId,
		eventType: EVENT_TYPES.ENTITY_RECORD_UPDATED,
		eventSource: source,
		payload: {
			entityType,
			entityId,
			...(opts?.singleChange ?? {}),
			metadata: {
				changedFields,
				...(emitterMetadata(ctx, opts?.cascade) ?? {}),
			},
		},
		status: "pending",
		correlationId: correlationId || `${entityType}-${entityId}-${Date.now()}`,
		createdAt: Date.now(),
		attemptCount: 0,
	});

	// Claim (or ride) a single scheduled processEvents wake.
	await scheduleEventProcessing(ctx);

	return eventId;
}

/**
 * Pick the next batch of pending events with per-org fairness.
 *
 * The old global oldest-first FIFO let one org's bulk import delay every other
 * org's triggers. Instead: skip-scan by_status_org for distinct orgIds that
 * have pending work (every probe lands on an org with a queued event), take
 * up to PER_ORG_BATCH pending events per org (oldest first within the org),
 * then top up the remainder from the global-oldest FIFO — so age-based
 * progress is still guaranteed when pending orgs outnumber the discovery
 * budget.
 */
async function selectFairBatch(
	ctx: MutationCtx,
): Promise<Doc<"domainEvents">[]> {
	const selected: Doc<"domainEvents">[] = [];
	const selectedIds = new Set<string>();
	const roundRobinShare = BATCH_SIZE - FIFO_RESERVE;

	let orgCursor: Id<"organizations"> | null = null;
	for (
		let probes = 0;
		probes < ORG_DISCOVERY_LIMIT && selected.length < roundRobinShare;
		probes++
	) {
		const cursor: Id<"organizations"> | null = orgCursor;
		const nextOrgRow: Doc<"domainEvents"> | null =
			cursor === null
				? await ctx.db
						.query("domainEvents")
						.withIndex("by_status_org", (q) => q.eq("status", "pending"))
						.first()
				: await ctx.db
						.query("domainEvents")
						.withIndex("by_status_org", (q) =>
							q.eq("status", "pending").gt("orgId", cursor),
						)
						.first();
		if (!nextOrgRow) break;
		orgCursor = nextOrgRow.orgId;

		const pending = await ctx.db
			.query("domainEvents")
			.withIndex("by_org_status", (q) =>
				q.eq("orgId", nextOrgRow.orgId).eq("status", "pending"),
			)
			.take(Math.min(PER_ORG_BATCH, roundRobinShare - selected.length));
		for (const event of pending) {
			selected.push(event);
			selectedIds.add(event._id);
		}
	}

	// Starvation guard / top-up: the globally oldest pending events fill the
	// rest of the batch, deduped against the round-robin picks.
	if (selected.length < BATCH_SIZE) {
		const oldest = await ctx.db
			.query("domainEvents")
			.withIndex("by_status", (q) => q.eq("status", "pending"))
			.order("asc")
			.take(BATCH_SIZE);
		for (const event of oldest) {
			if (selected.length >= BATCH_SIZE) break;
			if (!selectedIds.has(event._id)) {
				selected.push(event);
			}
		}
	}

	return selected;
}

/**
 * Process pending events from the queue
 * This is the event loop that picks up and dispatches events
 */
export const processEvents = internalMutation({
	args: {},
	handler: async (ctx) => {
		const pendingEvents = await selectFairBatch(ctx);

		if (pendingEvents.length === 0) {
			// A retry wake extends the lease by RETRY_DELAY_MS + CLAIM_TTL_MS; if a
			// concurrent chain drained the queue first, that lease would gate new
			// emits until it expires — release it so the next emit wakes promptly.
			if (!process.env.VITEST) {
				await releaseClaimLease(ctx);
			}
			return { processed: 0 };
		}

		let processed = 0;
		let failed = 0;
		let retryScheduled = false;

		for (const event of pendingEvents) {
			// Mark as processing
			await ctx.db.patch(event._id, {
				status: "processing",
				attemptCount: (event.attemptCount || 0) + 1,
			});

			try {
				// Dispatch to appropriate handler based on event type
				await dispatchEvent(ctx, event);

				// Mark as completed
				await ctx.db.patch(event._id, {
					status: "completed",
					processedAt: Date.now(),
				});
				processed++;
			} catch (error) {
				const attemptCount = (event.attemptCount || 0) + 1;
				const errorMessage =
					error instanceof Error ? error.message : "Unknown error";

				if (attemptCount >= MAX_RETRY_ATTEMPTS) {
					// Max retries exceeded, mark as failed
					await ctx.db.patch(event._id, {
						status: "failed",
						errorMessage: `Failed after ${attemptCount} attempts: ${errorMessage}`,
						failedAt: Date.now(),
					});
					failed++;

					// Dead-letter is terminal — surface it in PostHog error tracking.
					const org = await ctx.db.get(event.orgId);
					await trackServerException(ctx, {
						error,
						source: "event_bus",
						...(org
							? {
									distinctId: `org:${org.clerkOrganizationId}`,
									groups: { organization: org.clerkOrganizationId },
								}
							: {}),
						properties: {
							event_type: event.eventType,
							attempt_count: attemptCount,
						},
					});
				} else {
					// Schedule retry
					await ctx.db.patch(event._id, {
						status: "pending",
						errorMessage: errorMessage,
					});
					// Schedule retry processing, extending the claim lease to
					// cover the delay plus a fresh dispatch window.
					if (!process.env.VITEST) {
						await extendClaimLease(ctx, RETRY_DELAY_MS + CLAIM_TTL_MS);
					}
					await ctx.scheduler.runAfter(
						RETRY_DELAY_MS,
						internal.eventBus.processEvents,
						{},
					);
					retryScheduled = true;
				}
			}
		}

		// A short batch means the queue was empty at read time (selectFairBatch
		// tops up to BATCH_SIZE); the 5-minute kick covers a dropped wake.
		if (pendingEvents.length >= BATCH_SIZE) {
			if (!process.env.VITEST) {
				await extendClaimLease(ctx, CLAIM_TTL_MS);
			}
			await ctx.scheduler.runAfter(0, internal.eventBus.processEvents, {});
		} else if (!retryScheduled && !process.env.VITEST) {
			// Releasing under a pending retry would let the next emit re-run the
			// failed event before RETRY_DELAY_MS and burn an attempt.
			await releaseClaimLease(ctx);
		}

		return { processed, failed };
	},
});

/**
 * Extend (or create) the singleton claim doc's lease so a live rechain keeps
 * gating fresh scheduleEventProcessing calls until it's due.
 */
async function extendClaimLease(
	ctx: MutationCtx,
	extendByMs: number,
): Promise<void> {
	const row = await ctx.db.query("eventDispatchState").first();
	if (!row) {
		await ctx.db.insert("eventDispatchState", {
			scheduledUntil: Date.now() + extendByMs,
		});
		return;
	}
	// The singleton row conflicts with every concurrent emitter, so only pay the
	// write when the lease is close enough to expiry to matter.
	if (row.scheduledUntil > Date.now() + CLAIM_TTL_MS / 2) {
		return;
	}
	await ctx.db.patch(row._id, { scheduledUntil: Date.now() + extendByMs });
}

/** Release the singleton claim doc so the next emit re-claims a fresh wake. */
async function releaseClaimLease(ctx: MutationCtx): Promise<void> {
	const row = await ctx.db.query("eventDispatchState").first();
	if (!row) {
		await ctx.db.insert("eventDispatchState", { scheduledUntil: 0 });
		return;
	}
	if (row.scheduledUntil === 0 && row.generation === undefined) return;
	await ctx.db.patch(row._id, { scheduledUntil: 0, generation: undefined });
}

/**
 * Dispatch an event to its registered handlers
 * This is the event router that maps event types to handlers
 */
async function dispatchEvent(
	ctx: MutationCtx,
	event: Doc<"domainEvents">,
): Promise<void> {
	switch (event.eventType) {
		case EVENT_TYPES.ENTITY_STATUS_CHANGED: {
			// Extract execution chain context from metadata (for cascading automations)
			const metadata = event.payload.metadata as
				| {
						executionChain?: string[];
						recursionDepth?: number;
						isCascade?: boolean;
						actorUserId?: string;
				  }
				| undefined;

			// Route to automation executor with chain context
			await ctx.scheduler.runAfter(
				0,
				internal.automationExecutor.handleStatusChangeEvent,
				{
					eventId: event._id,
					orgId: event.orgId,
					entityType: event.payload.entityType,
					entityId: event.payload.entityId,
					fromStatus: event.payload.oldValue as string,
					toStatus: event.payload.newValue as string,
					correlationId: event.correlationId,
					// Pass execution chain for cascading automations
					executionChain: metadata?.executionChain,
					recursionDepth: metadata?.recursionDepth,
					actorUserId: metadata?.actorUserId,
				},
			);
			break;
		}

		case EVENT_TYPES.ENTITY_RECORD_CREATED:
		case EVENT_TYPES.ENTITY_RECORD_UPDATED: {
			// Route to the automation executor, mirroring the status_changed
			// dispatch above. Record events carry their own cascade context
			// (executionChain/recursionDepth) in payload.metadata, so only
			// eventId/orgId are needed here.
			await ctx.scheduler.runAfter(
				0,
				internal.automationExecutor.handleRecordEvent,
				{
					eventId: event._id,
					orgId: event.orgId,
				},
			);
			break;
		}

		case EVENT_TYPES.AUTOMATION_TRIGGERED:
		case EVENT_TYPES.AUTOMATION_COMPLETED:
		case EVENT_TYPES.AUTOMATION_FAILED:
			// These are informational events, no handler needed
			// They can be used for monitoring, analytics, webhooks, etc.
			break;

		default:
			console.warn(`No handler registered for event type: ${event.eventType}`);
	}
}

/**
 * Get events by correlation ID for debugging/tracing
 */
// Raw internalQuery — no factory variant exists; if exposing user-scoped data, prefer userQuery.
export const getEventsByCorrelation = internalQuery({
	args: {
		correlationId: v.string(),
	},
	handler: async (ctx, args) => {
		return await ctx.db
			.query("domainEvents")
			.withIndex("by_correlation", (q) =>
				q.eq("correlationId", args.correlationId),
			)
			.collect();
	},
});

/**
 * Replay failed events (for recovery)
 */
export const replayFailedEvents = internalMutation({
	args: {
		orgId: v.optional(v.id("organizations")),
		limit: v.optional(v.number()),
	},
	handler: async (ctx, args) => {
		let failedEvents;

		if (args.orgId) {
			// Use by_org_status index when orgId is provided
			const orgId = args.orgId;
			failedEvents = await ctx.db
				.query("domainEvents")
				.withIndex("by_org_status", (q) =>
					q.eq("orgId", orgId).eq("status", "failed"),
				)
				.take(args.limit || 100);
		} else {
			// Query all failed events without org filter
			failedEvents = await ctx.db
				.query("domainEvents")
				.withIndex("by_status", (q) => q.eq("status", "failed"))
				.take(args.limit || 100);
		}

		let replayed = 0;
		for (const event of failedEvents) {
			await ctx.db.patch(event._id, {
				status: "pending",
				attemptCount: 0,
				errorMessage: undefined,
				failedAt: undefined,
			});
			replayed++;
		}

		// Trigger processing
		if (replayed > 0) {
			await scheduleEventProcessing(ctx);
		}

		return { replayed };
	},
});

/**
 * Cleanup old processed events (retention policy).
 *
 * Self-rechains while rows remain: a single fixed-size daily pass deletes less
 * than a busy day inserts, so the table would otherwise grow monotonically.
 */
const MAX_CLEANUP_PASSES = 200;

export const cleanupOldEvents = internalMutation({
	args: {
		olderThanDays: v.optional(v.number()),
		batchSize: v.optional(v.number()),
		pass: v.optional(v.number()),
	},
	handler: async (
		ctx,
		args,
	): Promise<{ deleted: number; hasMore: boolean }> => {
		const retentionDays = args.olderThanDays ?? 7; // Default: 7 days for processed events
		const batchSize = args.batchSize ?? 500;
		const pass = args.pass ?? 0;

		const cutoffTime = Date.now() - retentionDays * 24 * 60 * 60 * 1000;

		// Completed rows only. Failed rows are retained deliberately as dead
		// letters for replayFailedEvents and are never swept here.
		const oldEvents = await ctx.db
			.query("domainEvents")
			.withIndex("by_status", (q) =>
				q.eq("status", "completed").lt("createdAt", cutoffTime),
			)
			.take(batchSize);

		let deleted = 0;
		for (const event of oldEvents) {
			await ctx.db.delete(event._id);
			deleted++;
		}

		// Deletes always make progress, so this terminates; the pass cap is a
		// runaway guard, not the expected exit.
		const hasMore = deleted >= batchSize && pass + 1 < MAX_CLEANUP_PASSES;
		if (hasMore) {
			await ctx.scheduler.runAfter(0, internal.eventBus.cleanupOldEvents, {
				olderThanDays: args.olderThanDays,
				batchSize: args.batchSize,
				pass: pass + 1,
			});
		} else if (deleted >= batchSize) {
			console.warn(
				`cleanupOldEvents hit the ${MAX_CLEANUP_PASSES}-pass cap with rows still pending`,
			);
		}

		console.log(
			`Cleaned up ${deleted} old domain events (older than ${retentionDays} days, pass ${pass})`,
		);

		return { deleted, hasMore };
	},
});

/**
 * Backlog safety net (run from crons.ts on a 5-minute interval). Rescues a
 * backlog if a scheduled wake was dropped and no new emit arrives to
 * re-claim — the lease expires via TTL either way, so this just makes sure
 * something eventually re-claims it even with zero emit traffic.
 */
export const kickEventProcessing = internalMutation({
	args: {},
	returns: v.null(),
	handler: async (ctx) => {
		const pending = await ctx.db
			.query("domainEvents")
			.withIndex("by_status", (q) => q.eq("status", "pending"))
			.first();
		if (pending) {
			// A dropped wake always leaves an expired lease, so a live lease means
			// a chain is still running and the rescue isn't needed — skipping it
			// keeps this cron off the singleton row that every emitter reads.
			const row = await ctx.db.query("eventDispatchState").first();
			if (row && row.scheduledUntil > Date.now()) {
				return null;
			}
			await extendClaimLease(ctx, CLAIM_TTL_MS);
			await ctx.scheduler.runAfter(0, internal.eventBus.processEvents, {});
		}
		return null;
	},
});
