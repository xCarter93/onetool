import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import { MutationCtx, QueryCtx, query } from "./_generated/server";
import { normalizeContactEmail } from "./clientContacts";
import {
	emitRecordCreatedEvent,
	emitRecordUpdatedEvent,
	emitStatusChangeEvent,
} from "./eventBus";
import { ActivityHelpers } from "./lib/activities";
import { getCurrentUserOrgId } from "./lib/auth";
import { computeFieldChanges } from "./lib/changeTracking";
import { filterUndefined, requireUpdates } from "./lib/crud";
import {
	consumeMeter,
	entitlementsFromIdentity,
	requireMeterCapacity,
} from "./lib/entitlements";
import {
	optionalUserQuery,
	type UserMutationCtx,
	userMutation,
} from "./lib/factories";
import { assertExpectedValues, withReceipt } from "./lib/mutationReceipts";
import {
	assertClientCapacity,
	assertClientCapacityForTransition,
} from "./lib/planCaps";
import { SERVER_EVENTS, trackServerEvent } from "./lib/posthog";
import { emptyListResult, getOptionalOrgId } from "./lib/queries";
import {
	kickQboSyncWorker,
	maybeEnqueueQboSync,
} from "./lib/quickbooksEnqueue";
import { calculateQuoteTotals } from "./lib/quoteTotals";
import { internalMutation, mutation } from "./lib/triggers";
import {
	IMPORT_MAX_ROWS_PER_CALL,
	IMPORT_MAX_ROWS_PER_DAY,
	rateLimiter,
} from "./rateLimits";

/**
 * Client operations
 *
 * Uses shared CRUD utilities from lib/crud.ts for consistent patterns.
 * Entity-specific business logic (like aggregates, archiving) remains here.
 */

// ============================================================================
// Local Helper Functions (entity-specific logic only)
// ============================================================================

/**
 * List all clients for the current user's organization
 */
async function listClientsForOrg(
	ctx: QueryCtx,
	indexName?: "by_org" | "by_status",
	includeArchived: boolean = false,
): Promise<Doc<"clients">[]> {
	const orgId = await getOptionalOrgId(ctx);
	if (!orgId) return emptyListResult();

	if (indexName) {
		const clients = await ctx.db
			.query("clients")
			.withIndex(indexName, (q) => q.eq("orgId", orgId))
			.collect();

		// Filter out archived clients unless explicitly requested
		if (!includeArchived) {
			return clients.filter((client) => client.status !== "archived");
		}

		return clients;
	}

	const clients = await ctx.db
		.query("clients")
		.withIndex("by_org", (q) => q.eq("orgId", orgId))
		.collect();

	// Filter out archived clients unless explicitly requested
	if (!includeArchived) {
		return clients.filter((client) => client.status !== "archived");
	}

	return clients;
}

/**
 * Mint a portal access id.
 *
 * The probe is deliberately org-agnostic: `by_portal_access_id` is a global
 * index and both readers (`portal/branding.ts`, `portal/otp.ts`) resolve with
 * `.unique()`, which throws on two matches. A duplicate therefore takes the
 * other tenant's portal offline entirely — shell, sign-in, and pay links.
 */
export async function mintPortalAccessId(
	ctx: UserMutationCtx,
): Promise<string> {
	for (let attempt = 0; attempt < 5; attempt++) {
		const candidate = crypto.randomUUID();
		const collision = await ctx.db
			.query("clients")
			.withIndex("by_portal_access_id", (q) =>
				q.eq("portalAccessId", candidate),
			)
			.first();
		if (!collision) return candidate;
	}
	throw new Error("Could not allocate a unique portal access id");
}

/**
 * Create a client with automatic orgId assignment
 */
async function createClientWithOrg(
	ctx: UserMutationCtx,
	data: Omit<Doc<"clients">, "_id" | "_creationTime" | "orgId">,
): Promise<Id<"clients">> {
	const clientData = {
		...data,
		orgId: ctx.orgId,
		// Overrides whatever the caller sent. A caller-chosen id let anyone who
		// had seen a victim org's portal link re-create it here and collide them
		// off the air; the "retry determinism" the old arg claimed to buy is not
		// real, since only the committed attempt's id persists and nothing has
		// read it yet.
		portalAccessId: await mintPortalAccessId(ctx),
	};

	return await ctx.db.insert("clients", clientData);
}

/**
 * Update a client with validation
 */
async function updateClientWithValidation(
	ctx: UserMutationCtx,
	id: Id<"clients">,
	updates: Partial<Doc<"clients">>,
): Promise<void> {
	// Validate client exists and belongs to user's org
	await ctx.orgEntity("clients", id);

	// Update the client
	await ctx.db.patch(id, updates);
}

// Define specific types for client operations
type ClientDocument = Doc<"clients">;
type ClientId = Id<"clients">;

// Interface for client statistics
interface ClientStats {
	total: number;
	byStatus: {
		lead: number;
		active: number;
		inactive: number;
		archived: number;
	};
	groupedByStatus: {
		prospective: number;
		active: number;
		inactive: number;
	};
	recentlyCreated: number;
}

/**
 * Get all clients for the current user's organization
 */
export const list = optionalUserQuery({
	args: {
		status: v.optional(
			v.union(
				v.literal("lead"),
				v.literal("active"),
				v.literal("inactive"),
				v.literal("archived"),
			),
		),
		includeArchived: v.optional(v.boolean()),
	},
	handler: async (ctx, args): Promise<ClientDocument[]> => {
		if (!ctx.orgId) return emptyListResult();
		await ctx.requireLevel("clients", "view");
		const includeArchived = args.includeArchived || false;

		const clients = args.status
			? await listClientsForOrg(ctx, "by_status", includeArchived)
			: await listClientsForOrg(ctx, "by_org", includeArchived);
		return await ctx.applyReadScope("clients", clients, (c, s) =>
			s.clientIds.has(c._id),
		);
	},
});

/**
 * Lightweight {_id, companyName} for every non-archived client — the pick-list
 * read for callers that never touch the rest of the document.
 */
export const listNamesForOrg = optionalUserQuery({
	args: {},
	handler: async (ctx) => {
		const orgId = ctx.orgId;
		if (!orgId) return [];
		await ctx.requireLevel("clients", "view");

		const clients = await ctx.db
			.query("clients")
			.withIndex("by_org", (q) => q.eq("orgId", orgId))
			.collect();
		const visible = await ctx.applyReadScope("clients", clients, (c, s) =>
			s.clientIds.has(c._id),
		);

		return visible
			.filter((c) => c.status !== "archived")
			.map((c) => ({
				_id: c._id,
				companyName: c.companyName,
			}));
	},
});

/**
 * Get only archived clients for the current user's organization
 */
// TODO: Candidate for deletion if confirmed unused.
export const listArchived = optionalUserQuery({
	args: {},
	handler: async (ctx): Promise<ClientDocument[]> => {
		const orgId = ctx.orgId;
		if (!orgId) return emptyListResult();
		await ctx.requireLevel("clients", "view");

		const clients = await ctx.db
			.query("clients")
			.withIndex("by_status", (q) =>
				q.eq("orgId", orgId).eq("status", "archived"),
			)
			.collect();
		return await ctx.applyReadScope("clients", clients, (c, s) =>
			s.clientIds.has(c._id),
		);
	},
});

/**
 * Get a specific client by ID
 */
export const get = optionalUserQuery({
	args: { id: v.id("clients") },
	handler: async (ctx, args): Promise<ClientDocument | null> => {
		if (!ctx.orgId) return null;
		await ctx.requireLevel("clients", "view");
		let client: ClientDocument;
		try {
			client = await ctx.orgEntity("clients", args.id);
		} catch (error) {
			if (
				error instanceof Error &&
				error.message.startsWith("Entity not found in clients:")
			) {
				return null;
			}
			throw error;
		}
		await ctx.requireRecordScope("clients", { clientId: client._id });
		return client;
	},
});

// Self-contained payload for the list-page detail drawer: the client with its
// primary contact + primary address (one-line composed strings), related
// project/quote/invoice rollups with ACCURATE totals (recomputed from line
// items), and the client's activity from the last 7 days.
interface ClientPreview {
	client: {
		_id: Id<"clients">;
		companyName: string;
		status: ClientDocument["status"];
		leadSource: string | null;
		communicationPreference: string | null;
		tags: string[];
		createdAt: number;
	};
	primaryContact: {
		name: string;
		email: string | null;
		phone: string | null;
		jobTitle: string | null;
	} | null;
	address: string | null;
	related: {
		projects: { count: number; active: number };
		quotes: { count: number; total: number };
		invoices: { count: number; total: number; outstanding: number };
	};
	activities: Array<{
		_id: Id<"activities">;
		description: string;
		activityType: string;
		timestamp: number;
		userName: string;
	}>;
}

/**
 * Get a compact, self-contained preview of a client for the detail drawer.
 * Resolves the primary contact + primary address, rolls up related
 * projects/quotes/invoices with ACCURATE totals recomputed from line items,
 * and returns the last 7 days of activity.
 */
export const getPreview = optionalUserQuery({
	// `now` pins the activity window to a caller-rounded instant so the result is cacheable.
	args: { id: v.id("clients"), now: v.optional(v.number()) },
	handler: async (ctx, args: any): Promise<ClientPreview | null> => {
		const orgId = ctx.orgId;
		if (!orgId) return null;
		await ctx.requireLevel("clients", "view");

		let client: ClientDocument;
		try {
			client = await ctx.orgEntity("clients", args.id);
		} catch (error) {
			if (
				error instanceof Error &&
				error.message.startsWith("Entity not found in clients:")
			) {
				return null;
			}
			throw error;
		}
		await ctx.requireRecordScope("clients", { clientId: client._id });

		// Primary contact (from clientContacts, not the client doc)
		const primaryContactDoc = await ctx.db
			.query("clientContacts")
			.withIndex("by_primary", (q: any) =>
				q.eq("clientId", args.id).eq("isPrimary", true),
			)
			.first();
		const primaryContact: ClientPreview["primaryContact"] = primaryContactDoc
			? {
					name: `${primaryContactDoc.firstName} ${primaryContactDoc.lastName}`.trim(),
					email: primaryContactDoc.email ?? null,
					phone: primaryContactDoc.phone ?? null,
					jobTitle: primaryContactDoc.jobTitle ?? null,
				}
			: null;

		// Primary address (one-line composed string)
		let address: string | null = null;
		const primaryProperty = await ctx.db
			.query("clientProperties")
			.withIndex("by_primary", (q: any) =>
				q.eq("clientId", args.id).eq("isPrimary", true),
			)
			.first();
		if (primaryProperty) {
			address =
				[
					primaryProperty.streetAddress,
					primaryProperty.city,
					[primaryProperty.state, primaryProperty.zipCode]
						.filter(Boolean)
						.join(" "),
				]
					.filter(Boolean)
					.join(", ") || null;
		}

		// Related projects (active = planned | in-progress)
		const projects = await ctx.db
			.query("projects")
			.withIndex("by_client", (q: any) => q.eq("clientId", args.id))
			.collect();
		const activeProjects = projects.filter(
			(p: Doc<"projects">) =>
				p.status === "planned" || p.status === "in-progress",
		).length;

		// Related quotes: recompute each total from current line items
		const quotes = await ctx.db
			.query("quotes")
			.withIndex("by_client", (q: any) => q.eq("clientId", args.id))
			.collect();
		// Recompute quote totals concurrently; a serial await loop would issue
		// one DB round-trip per quote (each reads its line items).
		const quoteTotals = await Promise.all(
			quotes.map((quote) =>
				calculateQuoteTotals(ctx, quote._id, {
					discountEnabled: quote.discountEnabled,
					discountAmount: quote.discountAmount,
					discountType: quote.discountType,
					taxEnabled: quote.taxEnabled,
					taxRate: quote.taxRate,
				}),
			),
		);
		const quotesTotal = quoteTotals.reduce((sum, { total }) => sum + total, 0);

		// Related invoices: recompute each total inline (subtotal Σ line-item
		// total, minus discount, plus tax); outstanding excludes paid/cancelled.
		const invoices = await ctx.db
			.query("invoices")
			.withIndex("by_client", (q: any) => q.eq("clientId", args.id))
			.collect();
		// Fetch invoice line items concurrently to avoid a serial DB waterfall
		// (one round-trip per invoice).
		const invoiceTotals = await Promise.all(
			invoices.map(async (invoice) => {
				const lineItems = await ctx.db
					.query("invoiceLineItems")
					.withIndex("by_invoice", (q: any) => q.eq("invoiceId", invoice._id))
					.collect();
				const subtotal = lineItems.reduce(
					(sum: number, li: Doc<"invoiceLineItems">) => sum + li.total,
					0,
				);
				let total = subtotal;
				if (invoice.discountAmount) total -= invoice.discountAmount;
				if (invoice.taxAmount) total += invoice.taxAmount;
				return { total, status: invoice.status };
			}),
		);
		let invoicesTotal = 0;
		let invoicesOutstanding = 0;
		for (const { total, status } of invoiceTotals) {
			invoicesTotal += total;
			if (status !== "paid" && status !== "cancelled") {
				invoicesOutstanding += total;
			}
		}

		// Recent activity for this client (last 7 days). Activities are keyed
		// generically by entityType/entityId, so query by_entity then filter.
		const cutoff = (args.now ?? Date.now()) - 7 * 24 * 60 * 60 * 1000;
		const activityRows = await ctx.db
			.query("activities")
			.withIndex("by_entity", (q: any) =>
				q.eq("entityType", "client").eq("entityId", args.id as string),
			)
			.filter((q: any) =>
				q.and(
					q.eq(q.field("orgId"), orgId),
					q.eq(q.field("isVisible"), true),
					q.gte(q.field("timestamp"), cutoff),
				),
			)
			.order("desc")
			.take(20);

		const userNameCache = new Map<string, string>();
		const activities: ClientPreview["activities"] = [];
		for (const activity of activityRows) {
			let userName = userNameCache.get(activity.userId);
			if (userName === undefined) {
				const actor = await ctx.db.get(activity.userId);
				userName = actor ? actor.name || actor.email : "Someone";
				userNameCache.set(activity.userId, userName);
			}
			activities.push({
				_id: activity._id,
				description: activity.description,
				activityType: activity.activityType,
				timestamp: activity.timestamp,
				userName,
			});
		}

		return {
			client: {
				_id: client._id,
				companyName: client.companyName,
				status: client.status,
				leadSource: client.leadSource ?? null,
				communicationPreference: client.communicationPreference ?? null,
				tags: client.tags ?? [],
				createdAt: client._creationTime,
			},
			primaryContact,
			address,
			related: {
				projects: { count: projects.length, active: activeProjects },
				quotes: { count: quotes.length, total: quotesTotal },
				invoices: {
					count: invoices.length,
					total: invoicesTotal,
					outstanding: invoicesOutstanding,
				},
			},
			activities,
		};
	},
});

/**
 * Create a new client
 */
export const create = userMutation({
	args: {
		// Company Information
		companyName: v.string(),
		companyDescription: v.optional(v.string()),

		// Status and Classification
		status: v.union(
			v.literal("lead"),
			v.literal("active"),
			v.literal("inactive"),
			v.literal("archived"),
		),
		leadSource: v.optional(
			v.union(
				v.literal("word-of-mouth"),
				v.literal("website"),
				v.literal("social-media"),
				v.literal("referral"),
				v.literal("advertising"),
				v.literal("trade-show"),
				v.literal("cold-outreach"),
				v.literal("community-page"),
				v.literal("other"),
			),
		),

		// Classification
		isActive: v.optional(v.boolean()),

		// Communication preferences
		communicationPreference: v.optional(
			v.union(v.literal("email"), v.literal("phone"), v.literal("both")),
		),

		// Metadata
		tags: v.optional(v.array(v.string())),
		notes: v.optional(v.string()),

		// Accepted for call-site compatibility and ignored: the id is minted
		// server-side by createClientWithOrg.
		portalAccessId: v.optional(v.string()),
	},
	handler: async (ctx, args): Promise<ClientId> => {
		// Free-plan ceiling. Enforced here (not in createClient) so the internal
		// paths — bulk import, community lead conversion — keep their behavior.
		await assertClientCapacity(ctx, ctx.orgId, args.status);
		return await createClient(ctx, args, "clients.create");
	},
});

/**
 * The full client-creation path: portal id, activity log, record_created
 * automations, and QuickBooks enqueue. Any surface that creates a client goes
 * through here — a bare db.insert skips the portal id and the automations.
 */
export async function createClient(
	ctx: UserMutationCtx,
	data: Omit<
		Doc<"clients">,
		| "_id"
		| "_creationTime"
		| "orgId"
		| "portalAccessId"
		| "createdByUserId"
		| "searchText"
	>,
	source: string,
): Promise<ClientId> {
	await ctx.requireLevel("clients", "modify");
	const clientId = await createClientWithOrg(ctx, {
		...data,
		createdByUserId: ctx.user._id,
	});

	// Get the created client for activity logging
	const client = await ctx.db.get(clientId);
	if (client) {
		await ActivityHelpers.clientCreated(ctx, client as ClientDocument);
		await emitRecordCreatedEvent(
			ctx,
			client.orgId,
			"client",
			client._id,
			source,
		);
		await maybeEnqueueQboSync(ctx, client.orgId, "client", client._id);
	}

	return clientId;
}

/**
 * Bulk create clients from CSV import
 */
export const bulkCreate = userMutation({
	args: {
		clients: v.array(
			v.object({
				// Company Information
				companyName: v.string(),
				companyDescription: v.optional(v.string()),

				// Status and Classification
				status: v.union(
					v.literal("lead"),
					v.literal("active"),
					v.literal("inactive"),
					v.literal("archived"),
				),
				leadSource: v.optional(
					v.union(
						v.literal("word-of-mouth"),
						v.literal("website"),
						v.literal("social-media"),
						v.literal("referral"),
						v.literal("advertising"),
						v.literal("trade-show"),
						v.literal("cold-outreach"),
						v.literal("community-page"),
						v.literal("other"),
					),
				),

				// Classification
				isActive: v.optional(v.boolean()),

				// Communication preferences
				communicationPreference: v.optional(
					v.union(v.literal("email"), v.literal("phone"), v.literal("both")),
				),

				// Metadata
				tags: v.optional(v.array(v.string())),
				notes: v.optional(v.string()),

				// Accepted and ignored — see clients.create.
				portalAccessId: v.optional(v.string()),

				// Optional nested sub-records for CSV import
				contacts: v.optional(
					v.array(
						v.object({
							firstName: v.string(),
							lastName: v.string(),
							email: v.optional(v.string()),
							phone: v.optional(v.string()),
							jobTitle: v.optional(v.string()),
						}),
					),
				),
				properties: v.optional(
					v.array(
						v.object({
							propertyName: v.optional(v.string()),
							propertyType: v.optional(
								v.union(
									v.literal("residential"),
									v.literal("commercial"),
									v.literal("industrial"),
									v.literal("retail"),
									v.literal("office"),
									v.literal("mixed-use"),
								),
							),
							streetAddress: v.string(),
							city: v.string(),
							state: v.string(),
							zipCode: v.string(),
							country: v.optional(v.string()),
						}),
					),
				),
			}),
		),
	},
	handler: async (
		ctx,
		args,
	): Promise<
		Array<{
			success: boolean;
			id?: ClientId;
			error?: string;
			warnings?: string[];
		}>
	> => {
		await ctx.requireLevel("clients", "modify");
		const userOrgId = await getCurrentUserOrgId(ctx);

		// Ops caps (all plans): bound one call, then the per-org daily budget.
		if (args.clients.length > IMPORT_MAX_ROWS_PER_CALL) {
			throw new ConvexError({
				code: "IMPORT_LIMIT",
				message: `Imports are limited to ${IMPORT_MAX_ROWS_PER_CALL} rows per request — split the file and try again.`,
			});
		}
		const daily = await rateLimiter.limit(ctx, "importedRowsDaily", {
			key: userOrgId,
			count: args.clients.length,
		});
		if (!daily.ok) {
			throw new ConvexError({
				code: "IMPORT_LIMIT",
				message: `Imports are limited to ${IMPORT_MAX_ROWS_PER_DAY} rows per day. Try again tomorrow.`,
			});
		}

		// Lifetime import budget (free plan): refuse when this call would
		// exceed it, and say how many rows still fit.
		const { plan } = await entitlementsFromIdentity(ctx);
		await requireMeterCapacity(
			ctx,
			userOrgId,
			"importedRows",
			plan,
			args.clients.length,
		);

		const results: Array<{
			success: boolean;
			id?: ClientId;
			error?: string;
			warnings?: string[];
		}> = [];

		let qboSyncQueued = false;
		for (const clientData of args.clients) {
			try {
				// Validate required fields
				if (!clientData.companyName || !clientData.companyName.trim()) {
					results.push({
						success: false,
						error: "Company name is required",
					});
					continue;
				}

				// Separate contacts/properties from client fields before insertion
				const { contacts, properties, ...clientFields } = clientData;

				// Type assertion needed because schema still has deprecated fields
				const clientId = await createClientWithOrg(ctx, {
					...clientFields,
					createdByUserId: ctx.user._id,
				} as any);

				// Get the created client for activity logging
				const client = await ctx.db.get(clientId);
				if (client) {
					await ActivityHelpers.clientCreated(ctx, client as ClientDocument);
				}

				// Create sub-records with warning-on-failure semantics
				const warnings: string[] = [];

				// Create contacts
				if (contacts && contacts.length > 0) {
					for (let i = 0; i < contacts.length; i++) {
						const contact = contacts[i];
						try {
							// Validate required contact fields
							if (
								!contact.firstName ||
								!contact.firstName.trim() ||
								!contact.lastName ||
								!contact.lastName.trim()
							) {
								warnings.push(
									`Contact creation skipped: firstName and lastName are both required`,
								);
								continue;
							}
							await ctx.db.insert("clientContacts", {
								...contact,
								email: normalizeContactEmail(contact.email),
								clientId,
								orgId: userOrgId,
								isPrimary: i === 0,
							});
						} catch (err) {
							warnings.push(
								`Contact creation failed: ${err instanceof Error ? err.message : "Unknown error"}`,
							);
						}
					}
				}

				// Create properties
				if (properties && properties.length > 0) {
					for (let i = 0; i < properties.length; i++) {
						const property = properties[i];
						try {
							// Validate required property fields
							if (
								!property.streetAddress ||
								!property.streetAddress.trim() ||
								!property.city ||
								!property.city.trim() ||
								!property.state ||
								!property.state.trim() ||
								!property.zipCode ||
								!property.zipCode.trim()
							) {
								warnings.push(
									`Property creation skipped: streetAddress, city, state, and zipCode are all required`,
								);
								continue;
							}
							const propertyId = await ctx.db.insert("clientProperties", {
								...property,
								clientId,
								orgId: userOrgId,
								isPrimary: i === 0,
							});
							// CSV addresses carry no coordinates (manual entry gets
							// them from Mapbox autofill); backfill out of band.
							await ctx.scheduler.runAfter(
								0,
								internal.geocodeActions.geocodeClientProperty,
								{ propertyId },
							);
						} catch (err) {
							warnings.push(
								`Property creation failed: ${err instanceof Error ? err.message : "Unknown error"}`,
							);
						}
					}
				}

				// A sync-queue hiccup must not fail a row that already imported.
				try {
					if (
						await maybeEnqueueQboSync(ctx, userOrgId, "client", clientId, {
							kick: false,
						})
					) {
						qboSyncQueued = true;
					}
				} catch (err) {
					warnings.push(
						`QuickBooks sync not queued: ${err instanceof Error ? err.message : "Unknown error"}`,
					);
				}

				results.push({
					success: true,
					id: clientId,
					warnings: warnings.length > 0 ? warnings : undefined,
				});
			} catch (error) {
				results.push({
					success: false,
					error:
						error instanceof Error ? error.message : "Unknown error occurred",
				});
			}
		}

		// Only rows actually written debit the lifetime budget.
		const written = results.filter((r) => r.success).length;
		await consumeMeter(ctx, userOrgId, "importedRows", { amount: written });

		if (qboSyncQueued) {
			await kickQboSyncWorker(ctx, userOrgId);
		}

		return results;
	},
});

/**
 * Update a client with type-safe partial updates
 */
export const update = userMutation({
	args: {
		id: v.id("clients"),
		// All fields are optional for updates
		companyName: v.optional(v.string()),
		companyDescription: v.optional(v.string()),
		status: v.optional(
			v.union(
				v.literal("lead"),
				v.literal("active"),
				v.literal("inactive"),
				v.literal("archived"),
			),
		),
		leadSource: v.optional(
			v.union(
				v.literal("word-of-mouth"),
				v.literal("website"),
				v.literal("social-media"),
				v.literal("referral"),
				v.literal("advertising"),
				v.literal("trade-show"),
				v.literal("cold-outreach"),
				v.literal("other"),
			),
		),
		isActive: v.optional(v.boolean()),
		communicationPreference: v.optional(
			v.union(v.literal("email"), v.literal("phone"), v.literal("both")),
		),
		tags: v.optional(v.array(v.string())),
		notes: v.optional(v.string()),
		idempotencyKey: v.optional(v.string()),
		expectedValues: v.optional(v.record(v.string(), v.any())),
	},
	handler: async (ctx, args): Promise<ClientId> => {
		await ctx.requireLevel("clients", "modify");
		const { id, idempotencyKey, expectedValues, ...updates } = args;

		return withReceipt(
			ctx,
			idempotencyKey,
			"clients.update",
			args,
			async () => {
				// Filter and validate updates
				const filteredUpdates = filterUndefined(updates);
				requireUpdates(filteredUpdates);

				// Get existing client to track status changes
				const existingClient = await ctx.orgEntity("clients", id);
				await ctx.requireRecordScope("clients", { clientId: id });
				assertExpectedValues(
					existingClient as unknown as Record<string, unknown>,
					expectedValues,
				);
				const oldStatus = existingClient.status;

				// Un-archiving through a status edit re-occupies a slot, so it faces the
				// same ceiling as clients.create.
				if (args.status) {
					await assertClientCapacityForTransition(
						ctx,
						ctx.orgId,
						oldStatus,
						args.status,
					);
				}

				// Compute field-level changes before applying the update
				const changes = computeFieldChanges(
					"client",
					existingClient as unknown as Record<string, unknown>,
					filteredUpdates as Record<string, unknown>,
				);

				await updateClientWithValidation(ctx, id, filteredUpdates);

				// Get the updated client for activity logging
				const client = await ctx.db.get(id);
				if (client) {
					await ActivityHelpers.clientUpdated(
						ctx,
						client as ClientDocument,
						changes,
					);

					// Emit status change event if status changed
					if (args.status && args.status !== oldStatus) {
						await emitStatusChangeEvent(
							ctx,
							client.orgId,
							"client",
							client._id,
							oldStatus,
							args.status,
							"clients.update",
						);
					}

					await emitRecordUpdatedEvent(
						ctx,
						client.orgId,
						"client",
						client._id,
						Object.keys(filteredUpdates).filter((key) => key !== "updatedAt"),
						"clients.update",
					);
					await maybeEnqueueQboSync(ctx, client.orgId, "client", client._id);
				}

				return id;
			},
		);
	},
});

/**
 * Archive a client (soft delete) - sets status to archived and archivedAt timestamp
 */
export const archive = userMutation({
	args: { id: v.id("clients") },
	handler: async (ctx, args): Promise<ClientId> => {
		await ctx.requireLevel("clients", "modify");
		// Validate client exists and belongs to user's org
		await ctx.orgEntity("clients", args.id);
		await ctx.requireRecordScope("clients", { clientId: args.id });

		// Archive the client by setting status to archived and adding archivedAt timestamp
		await ctx.db.patch(args.id, {
			status: "archived",
			archivedAt: Date.now(),
		});

		// Get the updated client for activity logging
		const client = await ctx.db.get(args.id);
		if (client) {
			await ActivityHelpers.clientUpdated(ctx, client as ClientDocument);
			// archive bypasses emitStatusChangeEvent, so fire analytics directly.
			await trackServerEvent(ctx, {
				event: SERVER_EVENTS.CLIENT_ARCHIVED,
				orgId: client.orgId,
				actorUserId: ctx.user?._id,
				properties: {
					entity_id: args.id,
					entity_type: "client",
					status: "archived",
				},
			});
		}

		return args.id;
	},
});

/**
 * PUB-10: Revoke a client's portal access. Deletes every portal session and
 * pending OTP for the client's contacts (signs out all devices) and rotates
 * portalAccessId so existing pay/portal links stop resolving. Use when a link
 * or device is compromised or a relationship ends. The workspace UI affordance
 * is a separate task; this mutation is the backend lever.
 */
export const revokePortalAccess = userMutation({
	args: { id: v.id("clients") },
	handler: async (ctx, args): Promise<{ portalAccessId: string }> => {
		await ctx.requireLevel("clients", "modify");
		await ctx.orgEntity("clients", args.id);
		await ctx.requireRecordScope("clients", { clientId: args.id });

		const contacts = await ctx.db
			.query("clientContacts")
			.withIndex("by_client", (q) => q.eq("clientId", args.id))
			.collect();

		for (const contact of contacts) {
			const sessions = await ctx.db
				.query("portalSessions")
				.withIndex("by_contact", (q) => q.eq("clientContactId", contact._id))
				.collect();
			for (const session of sessions) {
				await ctx.db.delete(session._id);
			}
			const otps = await ctx.db
				.query("portalOtpCodes")
				.withIndex("by_contact", (q) => q.eq("clientContactId", contact._id))
				.collect();
			for (const otp of otps) {
				await ctx.db.delete(otp._id);
			}
		}

		const portalAccessId = await mintPortalAccessId(ctx);
		await ctx.db.patch(args.id, { portalAccessId });
		return { portalAccessId };
	},
});

/**
 * Restore an archived client back to active status
 */
export const restore = userMutation({
	args: { id: v.id("clients") },
	handler: async (ctx, args): Promise<ClientId> => {
		await ctx.requireLevel("clients", "modify");
		// Validate client exists and belongs to user's org
		const client = await ctx.orgEntity("clients", args.id);
		await ctx.requireRecordScope("clients", { clientId: args.id });

		if (client.status !== "archived") {
			throw new Error("Only archived clients can be restored");
		}

		// A restore is an insert as far as the free-plan ceiling is concerned.
		await assertClientCapacityForTransition(
			ctx,
			ctx.orgId,
			client.status,
			"active",
		);

		// Restore the client by setting status back to active and removing archivedAt
		await ctx.db.patch(args.id, {
			status: "active",
			archivedAt: undefined,
		});

		// Get the updated client for activity logging
		const updatedClient = await ctx.db.get(args.id);
		if (updatedClient) {
			await ActivityHelpers.clientUpdated(ctx, updatedClient as ClientDocument);
		}

		return args.id;
	},
});

/**
 * Helper function to permanently delete a client and all related data
 */
async function permanentlyDeleteHandler(
	ctx: UserMutationCtx,
	args: { id: Id<"clients"> },
): Promise<ClientId> {
	// Validate client exists and belongs to user's org
	const client = await ctx.orgEntity("clients", args.id);
	await ctx.requireRecordScope("clients", { clientId: args.id });

	if (client.status !== "archived") {
		throw new Error("Only archived clients can be permanently deleted");
	}

	return await permanentlyDeleteSystemHandler(ctx, args);
}

/**
 * System-level helper function to permanently delete a client and all related data
 * This version doesn't require user authentication and is used by system operations
 */
async function permanentlyDeleteSystemHandler(
	ctx: MutationCtx,
	args: { id: Id<"clients"> },
): Promise<ClientId> {
	// Get client directly without user validation (system operation)
	const client = await ctx.db.get(args.id);

	if (!client) {
		throw new Error("Client not found");
	}

	if (client.status !== "archived") {
		throw new Error("Only archived clients can be permanently deleted");
	}

	// Delete all related data first
	const contacts = await ctx.db
		.query("clientContacts")
		.withIndex("by_client", (q) => q.eq("clientId", args.id))
		.collect();

	const properties = await ctx.db
		.query("clientProperties")
		.withIndex("by_client", (q) => q.eq("clientId", args.id))
		.collect();

	const projects = await ctx.db
		.query("projects")
		.withIndex("by_client", (q) => q.eq("clientId", args.id))
		.collect();

	const quotes = await ctx.db
		.query("quotes")
		.withIndex("by_client", (q) => q.eq("clientId", args.id))
		.collect();

	const invoices = await ctx.db
		.query("invoices")
		.withIndex("by_client", (q) => q.eq("clientId", args.id))
		.collect();

	const tasks = await ctx.db
		.query("tasks")
		.withIndex("by_client", (q) => q.eq("clientId", args.id))
		.collect();

	// Delete all related records
	for (const contact of contacts) {
		// PUB-23: sweep portal auth rows for this contact so a permanent client
		// delete does not leave orphaned session/OTP PII behind (previously only
		// the org-delete cascade cleared these tables).
		const portalSessions = await ctx.db
			.query("portalSessions")
			.withIndex("by_contact", (q) => q.eq("clientContactId", contact._id))
			.collect();
		for (const session of portalSessions) {
			await ctx.db.delete(session._id);
		}
		const portalOtpCodes = await ctx.db
			.query("portalOtpCodes")
			.withIndex("by_contact", (q) => q.eq("clientContactId", contact._id))
			.collect();
		for (const otp of portalOtpCodes) {
			await ctx.db.delete(otp._id);
		}
		await ctx.db.delete(contact._id);
	}

	for (const property of properties) {
		await ctx.db.delete(property._id);
	}

	for (const project of projects) {
		await ctx.db.delete(project._id);
	}

	for (const quote of quotes) {
		// Also delete quote line items
		const quoteLineItems = await ctx.db
			.query("quoteLineItems")
			.withIndex("by_quote", (q) => q.eq("quoteId", quote._id))
			.collect();

		for (const lineItem of quoteLineItems) {
			await ctx.db.delete(lineItem._id);
		}

		// Delete associated documents
		const documents = await ctx.db
			.query("documents")
			.withIndex("by_document", (q) =>
				q.eq("documentType", "quote").eq("documentId", quote._id),
			)
			.collect();

		for (const document of documents) {
			await ctx.db.delete(document._id);
		}

		await ctx.db.delete(quote._id);
	}

	for (const invoice of invoices) {
		// Also delete invoice line items
		const invoiceLineItems = await ctx.db
			.query("invoiceLineItems")
			.withIndex("by_invoice", (q) => q.eq("invoiceId", invoice._id))
			.collect();

		for (const lineItem of invoiceLineItems) {
			await ctx.db.delete(lineItem._id);
		}

		// Delete associated documents
		const documents = await ctx.db
			.query("documents")
			.withIndex("by_document", (q) =>
				q.eq("documentType", "invoice").eq("documentId", invoice._id),
			)
			.collect();

		for (const document of documents) {
			await ctx.db.delete(document._id);
		}

		await ctx.db.delete(invoice._id);
	}

	for (const task of tasks) {
		await ctx.db.delete(task._id);
	}

	// Finally delete the client itself
	await ctx.db.delete(args.id);
	return args.id;
}

/**
 * Permanently delete a client and all related data (used by cron job)
 * This is an internal function that should only be called by the cron job
 */
// TODO: Candidate for deletion if confirmed unused.
export const permanentlyDelete = userMutation({
	args: { id: v.id("clients") },
	handler: async (ctx, args): Promise<ClientId> => {
		await ctx.requireLevel("clients", "delete");
		return await permanentlyDeleteHandler(ctx, args);
	},
});

/**
 * Legacy delete function - now redirects to archive for backward compatibility
 * @deprecated Use archive() instead
 */
// TODO: Candidate for deletion if confirmed unused.
export const remove = userMutation({
	args: { id: v.id("clients") },
	handler: async (ctx, args): Promise<ClientId> => {
		await ctx.requireLevel("clients", "delete");
		await ctx.requireRecordScope("clients", { clientId: args.id });
		// For backward compatibility, redirect to archive
		// Archive the client by setting status to archived and adding archivedAt timestamp
		await ctx.db.patch(args.id, {
			status: "archived",
			archivedAt: Date.now(),
		});

		// Get the updated client for activity logging
		const client = await ctx.db.get(args.id);
		if (client) {
			await ActivityHelpers.clientUpdated(ctx, client as ClientDocument);
			// archive bypasses emitStatusChangeEvent, so fire analytics directly.
			await trackServerEvent(ctx, {
				event: SERVER_EVENTS.CLIENT_ARCHIVED,
				orgId: client.orgId,
				actorUserId: ctx.user?._id,
				properties: {
					entity_id: args.id,
					entity_type: "client",
					status: "archived",
				},
			});
		}

		return args.id;
	},
});

/**
 * Search clients with type-safe filtering
 */
// TODO: Candidate for deletion if confirmed unused.
export const search = optionalUserQuery({
	args: {
		query: v.string(),
		status: v.optional(
			v.union(
				v.literal("lead"),
				v.literal("active"),
				v.literal("inactive"),
				v.literal("archived"),
			),
		),
	},
	handler: async (ctx, args): Promise<ClientDocument[]> => {
		if (!ctx.orgId) return emptyListResult();
		await ctx.requireLevel("clients", "view");
		let clients = await listClientsForOrg(ctx, "by_org");
		clients = await ctx.applyReadScope("clients", clients, (c, s) =>
			s.clientIds.has(c._id),
		);

		// Type-safe filtering using proper type guards
		if (args.status) {
			clients = clients.filter(
				(client: ClientDocument) => client.status === args.status,
			);
		}

		// Search in company name and notes
		const searchQuery = args.query.toLowerCase();
		return clients.filter(
			(client: ClientDocument) =>
				client.companyName.toLowerCase().includes(searchQuery) ||
				(client.notes && client.notes.toLowerCase().includes(searchQuery)) ||
				(client.tags &&
					client.tags.some((tag: string) =>
						tag.toLowerCase().includes(searchQuery),
					)),
		);
	},
});

/**
 * Get client statistics for dashboard with proper typing
 */
const EMPTY_CLIENT_STATS: ClientStats = {
	total: 0,
	byStatus: { lead: 0, active: 0, inactive: 0, archived: 0 },
	groupedByStatus: { prospective: 0, active: 0, inactive: 0 },
	recentlyCreated: 0,
};

export const getStats = optionalUserQuery({
	// `now` anchors the 30-day "recently created" window.
	args: { now: v.optional(v.number()) },
	handler: async (ctx, args): Promise<ClientStats> => {
		if (!ctx.orgId) return EMPTY_CLIENT_STATS;
		await ctx.requireLevel("clients", "view");
		const allClients = await listClientsForOrg(ctx, "by_org", true);
		const clients = await ctx.applyReadScope("clients", allClients, (c, s) =>
			s.clientIds.has(c._id),
		);

		const stats: ClientStats = {
			total: clients.length,
			byStatus: {
				lead: 0,
				active: 0,
				inactive: 0,
				archived: 0,
			},
			groupedByStatus: {
				prospective: 0,
				active: 0,
				inactive: 0,
			},
			recentlyCreated: 0, // Last 30 days
		};

		const thirtyDaysAgo = (args.now ?? Date.now()) - 30 * 24 * 60 * 60 * 1000;

		clients.forEach((client: ClientDocument) => {
			// Type-safe status counting
			if (client.status in stats.byStatus) {
				stats.byStatus[client.status as keyof typeof stats.byStatus]++;
			}

			switch (client.status) {
				case "lead":
					stats.groupedByStatus.prospective++;
					break;
				case "active":
					stats.groupedByStatus.active++;
					break;
				case "inactive":
				case "archived":
					stats.groupedByStatus.inactive++;
					break;
				default:
					break;
			}

			// Count recently created
			if (client._creationTime > thirtyDaysAgo) {
				stats.recentlyCreated++;
			}
		});

		return stats;
	},
});

/**
 * Get clients with recent activity using proper types
 */
// TODO: Candidate for deletion if confirmed unused.
export const getRecentActivity = optionalUserQuery({
	args: { limit: v.optional(v.number()) },
	handler: async (ctx, args): Promise<ClientDocument[]> => {
		const limit = args.limit || 10;

		const orgId = ctx.orgId;
		if (!orgId) return emptyListResult();
		await ctx.requireLevel("clients", "view");

		// Get recent client-related activities
		const activities = await ctx.db
			.query("activities")
			.withIndex("by_type", (q) =>
				q.eq("orgId", orgId).eq("activityType", "client_created"),
			)
			.order("desc")
			.take(limit);

		// Get the clients for these activities with proper typing
		const clientPromises = activities.map((activity) =>
			ctx.db.get(activity.entityId as ClientId),
		);

		const clients = await Promise.all(clientPromises);

		const found = clients.filter(
			(client): client is ClientDocument => client !== null,
		);
		return await ctx.applyReadScope("clients", found, (c, s) =>
			s.clientIds.has(c._id),
		);
	},
});

/**
 * Get clients with their active project counts for display in lists
 */
/**
 * Return type for client with project count
 */
type ClientWithProjectCount = {
	id: string;
	name: string;
	location: string;
	activeProjects: number;
	lastActivity: string;
	status: "Active" | "Prospect" | "Paused" | "Archived";
	primaryContact: {
		name: string;
		email: string;
		jobTitle: string;
	} | null;
};

export const listWithProjectCounts = optionalUserQuery({
	args: {
		status: v.optional(
			v.union(
				v.literal("lead"),
				v.literal("active"),
				v.literal("inactive"),
				v.literal("archived"),
			),
		),
		includeArchived: v.optional(v.boolean()),
	},
	handler: async (ctx, args): Promise<ClientWithProjectCount[]> => {
		const includeArchived = args.includeArchived || false;

		const orgId = ctx.orgId;
		if (!orgId) return emptyListResult<ClientWithProjectCount>();
		await ctx.requireLevel("clients", "view");

		// Get clients based on status filter
		let clients: Doc<"clients">[];

		if (args.status) {
			// Use the by_status index to get clients with specific status
			clients = await ctx.db
				.query("clients")
				.withIndex("by_status", (q) =>
					q.eq("orgId", orgId).eq("status", args.status!),
				)
				.collect();
		} else {
			// For all clients, filter out archived unless explicitly requested
			clients = await ctx.db
				.query("clients")
				.withIndex("by_org", (q) => q.eq("orgId", orgId))
				.collect();

			if (!includeArchived) {
				clients = clients.filter((client) => client.status !== "archived");
			}
		}

		clients = await ctx.applyReadScope("clients", clients, (c, s) =>
			s.clientIds.has(c._id),
		);

		// Active project counts for the whole org in two index reads, grouped in
		// JS. The per-client query this replaces read EVERY project of that
		// client — the status narrowing was a post-read `.filter()` — so the old
		// shape scanned the org's entire projects table across N clients.
		const activeProjectCounts = new Map<Id<"clients">, number>();
		for (const status of ["planned", "in-progress"] as const) {
			const projects = await ctx.db
				.query("projects")
				.withIndex("by_status", (q) =>
					q.eq("orgId", orgId).eq("status", status),
				)
				.collect();
			for (const project of projects) {
				activeProjectCounts.set(
					project.clientId,
					(activeProjectCounts.get(project.clientId) ?? 0) + 1,
				);
			}
		}

		const clientsWithProjectCounts = await Promise.all(
			clients.map(async (client) => {
				// Get the primary contact for this client
				const primaryContact = await ctx.db
					.query("clientContacts")
					.withIndex("by_primary", (q) =>
						q.eq("clientId", client._id).eq("isPrimary", true),
					)
					.first();

				// Most recent activity. by_entity binds both key fields, so this is
				// a lookup inside one client's activities rather than a walk back
				// through the org's whole activity log. It also corrects the order:
				// the previous by_type read bound only orgId, so "desc" sorted by
				// activityType and returned an arbitrary — frequently older — row.
				// No orgId predicate needed: entityId is a globally unique client
				// _id, so this range can only hold that client's own activities.
				const lastActivity = await ctx.db
					.query("activities")
					.withIndex("by_entity", (q) =>
						q.eq("entityType", "client").eq("entityId", client._id),
					)
					.order("desc")
					.first();

				const lastActivityTime = lastActivity
					? lastActivity.timestamp
					: client._creationTime;

				return {
					id: client._id,
					name: client.companyName,
					// For location, we'll need to check if there's a primary contact with address
					location: "Not specified", // This could be enhanced with contact data
					activeProjects: activeProjectCounts.get(client._id) ?? 0,
					lastActivity: new Date(lastActivityTime).toISOString(),
					status:
						client.status === "active"
							? ("Active" as const)
							: client.status === "lead"
								? ("Prospect" as const)
								: client.status === "inactive"
									? ("Paused" as const)
									: client.status === "archived"
										? ("Archived" as const)
										: ("Paused" as const),
					primaryContact: primaryContact
						? {
								name: `${primaryContact.firstName} ${primaryContact.lastName}`,
								email: primaryContact.email || "No email",
								jobTitle: primaryContact.jobTitle || "No title",
							}
						: null,
				};
			}),
		);

		return clientsWithProjectCounts;
	},
});

/** Organizations dispatched per hop of the daily sweep. */
const CLEANUP_ORG_PAGE_SIZE = 200;

/** Bounds one org run's read and the deletes it schedules; the rest waits a day. */
const CLEANUP_ORG_CAP = 100;

const ARCHIVE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Cron entry for the archived-client sweep; argless so crons.ts stays a bare ref. */
export const cleanupArchivedClients = internalMutation({
	args: {},
	returns: v.null(),
	handler: async (ctx): Promise<null> => {
		await ctx.scheduler.runAfter(0, internal.clients.sweepArchivedClientOrgs, {
			cutoff: Date.now() - ARCHIVE_RETENTION_MS,
		});
		return null;
	},
});

/** Pages organizations so no single transaction scans the whole clients table. */
export const sweepArchivedClientOrgs = internalMutation({
	// `cutoff` is threaded through continuations so every page uses one instant.
	args: { cursor: v.optional(v.string()), cutoff: v.number() },
	returns: v.object({ scanned: v.number(), isDone: v.boolean() }),
	handler: async (ctx, args): Promise<{ scanned: number; isDone: boolean }> => {
		const cutoff = args.cutoff;
		const page = await ctx.db.query("organizations").paginate({
			numItems: CLEANUP_ORG_PAGE_SIZE,
			cursor: args.cursor ?? null,
		});

		for (const org of page.page) {
			await ctx.scheduler.runAfter(
				0,
				internal.clients.cleanupOrgArchivedClients,
				{ orgId: org._id, cutoff },
			);
		}

		if (!page.isDone) {
			await ctx.scheduler.runAfter(
				0,
				internal.clients.sweepArchivedClientOrgs,
				{ cursor: page.continueCursor, cutoff },
			);
		}

		return { scanned: page.page.length, isDone: page.isDone };
	},
});

export const cleanupOrgArchivedClients = internalMutation({
	args: { orgId: v.id("organizations"), cutoff: v.number() },
	returns: v.object({ queued: v.number() }),
	handler: async (ctx, args): Promise<{ queued: number }> => {
		// Unset archivedAt sorts before every number, so legacy archived rows
		// without one stay eligible.
		const eligible = await ctx.db
			.query("clients")
			.withIndex("by_status_archived", (q) =>
				q
					.eq("orgId", args.orgId)
					.eq("status", "archived")
					.lt("archivedAt", args.cutoff),
			)
			.take(CLEANUP_ORG_CAP);

		for (const client of eligible) {
			await ctx.scheduler.runAfter(
				0,
				internal.clients.permanentlyDeleteArchivedClient,
				{ id: client._id },
			);
		}

		return { queued: eligible.length };
	},
});

/** One client's cascade; scheduled per client to keep each transaction bounded. */
export const permanentlyDeleteArchivedClient = internalMutation({
	args: { id: v.id("clients") },
	returns: v.null(),
	handler: async (ctx, args): Promise<null> => {
		const client = await ctx.db.get(args.id);
		if (!client || client.status !== "archived") return null;
		await permanentlyDeleteSystemHandler(ctx, { id: args.id });
		return null;
	},
});
