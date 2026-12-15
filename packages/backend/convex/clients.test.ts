import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { Id } from "./_generated/dataModel";
import { setupConvexTest } from "./test.setup";

describe("Clients", () => {
	let t: ReturnType<typeof setupConvexTest>;

	beforeEach(() => {
		t = setupConvexTest();
		// bulkCreate schedules a geocode action per imported property. Fake
		// timers keep those jobs inside the test so none of them lands after
		// the transaction closes.
		vi.useFakeTimers();
	});

	afterEach(async () => {
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		vi.useRealTimers();
	});

	describe("create", () => {
		it("should create a client with valid data", async () => {
			const { userId, orgId } = await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});

				return { userId, orgId };
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			const clientId = await asUser.mutation(api.clients.create, {
				portalAccessId: crypto.randomUUID(),
				companyName: "Test Company",
				status: "active",
				leadSource: "website",
				notes: "Test notes",
			});

			expect(clientId).toBeDefined();

			const client = await asUser.query(api.clients.get, { id: clientId });
			expect(client).toMatchObject({
				companyName: "Test Company",
				status: "active",
				leadSource: "website",
				orgId,
			});
			expect(client?.portalAccessId).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
			);
		});

		// SEC-5: portalAccessId used to be a caller-controlled v.string(). Both
		// readers resolve `by_portal_access_id` with `.unique()`, so anyone who
		// had seen a victim org's portal link could re-create that id in their
		// own org and take the victim's portal offline until an admin revoked.
		it("ignores a caller-supplied portalAccessId (SEC-5)", async () => {
			await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "SEC5 User",
					email: "sec5@example.com",
					image: "https://example.com/i.jpg",
					externalId: "user_sec5",
				});
				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_sec5",
					name: "SEC5 Org",
					ownerUserId: userId,
				});
				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});
			});

			const asUser = t.withIdentity({
				subject: "user_sec5",
				activeOrgId: "org_sec5",
			});

			const clientId = await asUser.mutation(api.clients.create, {
				portalAccessId: "attacker-chosen-portal-id",
				companyName: "SEC5 Company",
				status: "active",
			});

			const client = await asUser.query(api.clients.get, { id: clientId });
			expect(client?.portalAccessId).not.toBe("attacker-chosen-portal-id");
			expect(client?.portalAccessId).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
			);
		});

		it("a second org cannot collide with another org's portalAccessId (SEC-5)", async () => {
			await t.run(async (ctx) => {
				for (const suffix of ["a", "b"]) {
					const userId = await ctx.db.insert("users", {
						name: `SEC5 ${suffix}`,
						email: `sec5_${suffix}@example.com`,
						image: "https://example.com/i.jpg",
						externalId: `user_sec5_${suffix}`,
					});
					const orgId = await ctx.db.insert("organizations", {
						clerkOrganizationId: `org_sec5_${suffix}`,
						name: `SEC5 Org ${suffix}`,
						ownerUserId: userId,
					});
					await ctx.db.insert("organizationMemberships", {
						orgId,
						userId,
						role: "admin",
					});
				}
			});

			const asVictim = t.withIdentity({
				subject: "user_sec5_a",
				activeOrgId: "org_sec5_a",
			});
			const asAttacker = t.withIdentity({
				subject: "user_sec5_b",
				activeOrgId: "org_sec5_b",
			});

			const victimClientId = await asVictim.mutation(api.clients.create, {
				companyName: "Victim Co",
				status: "active",
			});
			const victimPortalId = (
				await asVictim.query(api.clients.get, { id: victimClientId })
			)?.portalAccessId;
			expect(victimPortalId).toBeTruthy();

			const attackerClientId = await asAttacker.mutation(api.clients.create, {
				portalAccessId: victimPortalId,
				companyName: "Attacker Co",
				status: "active",
			});
			const attackerPortalId = (
				await asAttacker.query(api.clients.get, { id: attackerClientId })
			)?.portalAccessId;
			expect(attackerPortalId).not.toBe(victimPortalId);

			// The payoff: the readers use `.unique()`, which throws on two matches.
			const resolved = await t.run(async (ctx) => {
				return await ctx.db
					.query("clients")
					.withIndex("by_portal_access_id", (q) =>
						q.eq("portalAccessId", victimPortalId),
					)
					.unique();
			});
			expect(resolved?._id).toBe(victimClientId);
		});

		it("should create client with minimal required fields", async () => {
			await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			const clientId = await asUser.mutation(api.clients.create, {
				portalAccessId: crypto.randomUUID(),
				companyName: "Minimal Client",
				status: "lead",
			});

			expect(clientId).toBeDefined();

			const client = await asUser.query(api.clients.get, { id: clientId });
			expect(client).toMatchObject({
				companyName: "Minimal Client",
				status: "lead",
			});
			expect(client?.portalAccessId).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
			);
		});
	});

	describe("bulkCreate", () => {
		it("should create multiple clients successfully", async () => {
			await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			const results = await asUser.mutation(api.clients.bulkCreate, {
				clients: [
					{
						portalAccessId: crypto.randomUUID(),
						companyName: "Client 1",
						status: "active",
					},
					{
						portalAccessId: crypto.randomUUID(),
						companyName: "Client 2",
						status: "lead",
					},
					{
						portalAccessId: crypto.randomUUID(),
						companyName: "Client 3",
						status: "lead",
					},
				],
			});

			expect(results).toHaveLength(3);
			expect(results.every((r) => r.success)).toBe(true);

			const clients = await asUser.query(api.clients.list, {});
			expect(clients).toHaveLength(3);
			expect(clients.every((client) => Boolean(client.portalAccessId))).toBe(
				true,
			);
			expect(new Set(clients.map((client) => client.portalAccessId)).size).toBe(
				3,
			);
		});

		it("should handle validation errors in bulk create", async () => {
			await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			const results = await asUser.mutation(api.clients.bulkCreate, {
				clients: [
					{
						portalAccessId: crypto.randomUUID(),
						companyName: "Valid Client",
						status: "active",
					},
					{
						portalAccessId: crypto.randomUUID(),
						companyName: "", // Invalid: empty name
						status: "lead",
					},
				],
			});

			expect(results).toHaveLength(2);
			expect(results[0].success).toBe(true);
			expect(results[1].success).toBe(false);
			expect(results[1].error).toContain("Company name is required");

			// Only the valid client should be created
			const clients = await asUser.query(api.clients.list, {});
			expect(clients).toHaveLength(1);
		});
	});

	describe("list", () => {
		it("should return empty array when no clients exist", async () => {
			await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			const clients = await asUser.query(api.clients.list, {});
			expect(clients).toEqual([]);
		});

		it.skip("should filter clients by status", async () => {
			await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			// Create clients with different statuses
			await asUser.mutation(api.clients.create, {
				portalAccessId: crypto.randomUUID(),
				companyName: "Active Client",
				status: "active",
			});

			await asUser.mutation(api.clients.create, {
				portalAccessId: crypto.randomUUID(),
				companyName: "Lead Client",
				status: "lead",
			});

			await asUser.mutation(api.clients.create, {
				portalAccessId: crypto.randomUUID(),
				companyName: "Inactive Client",
				status: "inactive",
			});

			const activeClients = await asUser.query(api.clients.list, {
				status: "active",
			});
			expect(activeClients).toHaveLength(1);
			expect(activeClients[0].companyName).toBe("Active Client");

			const leadClients = await asUser.query(api.clients.list, {
				status: "lead",
			});
			expect(leadClients).toHaveLength(1);
			expect(leadClients[0].companyName).toBe("Lead Client");

			const allClients = await asUser.query(api.clients.list, {});
			expect(allClients).toHaveLength(3);
		});

		// TODO: Re-enable after fixing async event emission transaction issue
		it.skip("should exclude archived clients by default", async () => {
			await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			const activeClientId = await asUser.mutation(api.clients.create, {
				portalAccessId: crypto.randomUUID(),
				companyName: "Active Client",
				status: "active",
			});

			const archivedClientId = await asUser.mutation(api.clients.create, {
				portalAccessId: crypto.randomUUID(),
				companyName: "To Archive",
				status: "active",
			});

			// Archive one client
			await asUser.mutation(api.clients.archive, { id: archivedClientId });

			// Default list should only show active
			const clients = await asUser.query(api.clients.list, {});
			expect(clients).toHaveLength(1);
			expect(clients[0].status).toBe("active");

			// Include archived should show both
			const allClients = await asUser.query(api.clients.list, {
				includeArchived: true,
			});
			expect(allClients).toHaveLength(2);
		});
	});

	describe("update", () => {
		// TODO: Re-enable after fixing async event emission transaction issue
		it.skip("should update client fields", async () => {
			const { userId, clientId } = await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});

				const clientId = await ctx.db.insert("clients", {
					orgId,
					companyName: "Original Name",
					status: "lead",
				});

				return { userId, clientId };
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			await asUser.mutation(api.clients.update, {
				id: clientId,
				companyName: "Updated Name",
				status: "active",
				leadSource: "website",
				notes: "Updated notes",
			});

			const client = await asUser.query(api.clients.get, { id: clientId });
			expect(client).toMatchObject({
				companyName: "Updated Name",
				status: "active",
				leadSource: "website",
				notes: "Updated notes",
			});
		});

		it("should throw error when no updates provided", async () => {
			const { userId, clientId } = await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});

				const clientId = await ctx.db.insert("clients", {
					orgId,
					companyName: "Test Client",
					status: "active",
				});

				return { userId, clientId };
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			await expect(
				asUser.mutation(api.clients.update, {
					id: clientId,
				}),
			).rejects.toThrowError("No valid updates provided");
		});
	});

	describe("archive and restore", () => {
		// TODO: Re-enable after fixing async event emission transaction issue
		it.skip("should archive a client", async () => {
			const { userId, clientId } = await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});

				const clientId = await ctx.db.insert("clients", {
					orgId,
					companyName: "Test Client",
					status: "active",
				});

				return { userId, clientId };
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			await asUser.mutation(api.clients.archive, { id: clientId });

			const client = await asUser.query(api.clients.get, { id: clientId });
			expect(client?.status).toBe("archived");
			expect(client?.archivedAt).toBeDefined();
		});

		// TODO: Re-enable after fixing async event emission transaction issue
		it.skip("should restore an archived client", async () => {
			const { userId, clientId } = await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});

				const clientId = await ctx.db.insert("clients", {
					orgId,
					companyName: "Test Client",
					status: "archived",
					archivedAt: Date.now(),
				});

				return { userId, clientId };
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			await asUser.mutation(api.clients.restore, { id: clientId });

			const client = await asUser.query(api.clients.get, { id: clientId });
			expect(client?.status).toBe("active");
			expect(client?.archivedAt).toBeUndefined();
		});

		it("should throw error when restoring non-archived client", async () => {
			const { userId, clientId } = await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});

				const clientId = await ctx.db.insert("clients", {
					orgId,
					companyName: "Test Client",
					status: "active",
				});

				return { userId, clientId };
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			await expect(
				asUser.mutation(api.clients.restore, { id: clientId }),
			).rejects.toThrowError("Only archived clients can be restored");
		});
	});

	describe("cleanupOrgArchivedClients", () => {
		it("queues archived clients older than the cutoff regardless of creation order", async () => {
			const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
			const orgId = await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "cleanup@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_cleanup",
				});
				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_cleanup",
					name: "Cleanup Org",
					ownerUserId: userId,
				});
				const insert = (
					companyName: string,
					status: "archived" | "active",
					archivedAt?: number,
				) =>
					ctx.db.insert("clients", { orgId, companyName, status, archivedAt });
				// Recent rows come first so they would fill a creation-ordered prefix.
				await insert("Recent", "archived", cutoff + 60_000);
				await insert("Old", "archived", cutoff - 60_000);
				await insert("Legacy", "archived");
				await insert("Active", "active", cutoff - 60_000);
				return orgId;
			});

			const result = await t.mutation(
				internal.clients.cleanupOrgArchivedClients,
				{
					orgId,
					cutoff,
				},
			);
			expect(result).toEqual({ queued: 2 });
		});
	});

	describe("getStats", () => {
		// TODO: Re-enable after fixing async event emission transaction issue
		it.skip("should return correct client statistics", async () => {
			await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			// Create clients with different statuses and categories
			await asUser.mutation(api.clients.create, {
				portalAccessId: crypto.randomUUID(),
				companyName: "Active Client 1",
				status: "active",
				leadSource: "website",
			});

			await asUser.mutation(api.clients.create, {
				portalAccessId: crypto.randomUUID(),
				companyName: "Active Client 2",
				status: "active",
				leadSource: "referral",
			});

			await asUser.mutation(api.clients.create, {
				portalAccessId: crypto.randomUUID(),
				companyName: "Lead Client",
				status: "lead",
				leadSource: "website",
			});

			await asUser.mutation(api.clients.create, {
				portalAccessId: crypto.randomUUID(),
				companyName: "Inactive Client",
				status: "inactive",
				leadSource: "word-of-mouth",
			});

			const stats = await asUser.query(api.clients.getStats, {});

			expect(stats.total).toBe(4);
			expect(stats.byStatus.active).toBe(2);
			expect(stats.byStatus.lead).toBe(1);
			expect(stats.byStatus.inactive).toBe(1);
			expect(stats.byStatus.archived).toBe(0);

			expect(stats.groupedByStatus.active).toBe(2);
			expect(stats.groupedByStatus.prospective).toBe(1); // only lead
			expect(stats.groupedByStatus.inactive).toBe(1);
		});
	});

	describe("listNamesForOrg", () => {
		it("should return empty array when org has no clients", async () => {
			await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			const names = await asUser.query(api.clients.listNamesForOrg, {});
			expect(names).toEqual([]);
		});

		it("should return only _id and companyName for each client", async () => {
			await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			await asUser.mutation(api.clients.create, {
				portalAccessId: crypto.randomUUID(),
				companyName: "Acme Corp",
				status: "active",
				leadSource: "website",
				notes: "Some notes",
			});

			await asUser.mutation(api.clients.create, {
				portalAccessId: crypto.randomUUID(),
				companyName: "Beta Inc",
				status: "lead",
			});

			const names = await asUser.query(api.clients.listNamesForOrg, {});
			expect(names).toHaveLength(2);

			// Verify each result only has _id and companyName
			for (const entry of names) {
				expect(Object.keys(entry)).toHaveLength(2);
				expect(entry).toHaveProperty("_id");
				expect(entry).toHaveProperty("companyName");
			}

			const companyNames = names
				.map((n: { companyName: string }) => n.companyName)
				.sort();
			expect(companyNames).toEqual(["Acme Corp", "Beta Inc"]);
		});

		it("should not return clients from other organizations", async () => {
			await t.run(async (ctx) => {
				// Org 1
				const userId1 = await ctx.db.insert("users", {
					name: "User One",
					email: "user1@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_org1",
				});

				const orgId1 = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_one",
					name: "Org One",
					ownerUserId: userId1,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId: orgId1,
					userId: userId1,
					role: "admin",
				});

				// Org 2
				const userId2 = await ctx.db.insert("users", {
					name: "User Two",
					email: "user2@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_org2",
				});

				const orgId2 = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_two",
					name: "Org Two",
					ownerUserId: userId2,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId: orgId2,
					userId: userId2,
					role: "admin",
				});

				// Create client directly in org2
				await ctx.db.insert("clients", {
					orgId: orgId2,
					companyName: "Other Org Client",
					status: "active",
				});
			});

			const asUser1 = t.withIdentity({
				subject: "user_org1",
				activeOrgId: "org_one",
			});

			await asUser1.mutation(api.clients.create, {
				portalAccessId: crypto.randomUUID(),
				companyName: "My Client",
				status: "active",
			});

			const names = await asUser1.query(api.clients.listNamesForOrg, {});
			expect(names).toHaveLength(1);
			expect(names[0].companyName).toBe("My Client");
		});

		it("should not return archived clients", async () => {
			await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});

				// Create an archived client directly in db
				await ctx.db.insert("clients", {
					orgId,
					companyName: "Archived Client",
					status: "archived",
					archivedAt: Date.now(),
				});
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			// Also create an active client via API
			await asUser.mutation(api.clients.create, {
				portalAccessId: crypto.randomUUID(),
				companyName: "Active Client",
				status: "active",
			});

			const names = await asUser.query(api.clients.listNamesForOrg, {});
			expect(names).toHaveLength(1);
			expect(names[0].companyName).toBe("Active Client");
		});
	});

	describe("bulkCreate with contacts and properties", () => {
		it("should create a client with contacts array", async () => {
			const { orgId } = await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});

				return { orgId };
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			const results = await asUser.mutation(api.clients.bulkCreate, {
				clients: [
					{
						portalAccessId: crypto.randomUUID(),
						companyName: "Acme Corp",
						status: "active",
						contacts: [
							{
								firstName: "John",
								lastName: "Doe",
								email: "john@acme.com",
								phone: "555-1234",
							},
						],
					},
				],
			});

			expect(results).toHaveLength(1);
			expect(results[0].success).toBe(true);
			expect(results[0].id).toBeDefined();

			// Verify contact was created in DB
			const contacts = await t.run(async (ctx) => {
				return await ctx.db
					.query("clientContacts")
					.filter((q) => q.eq(q.field("orgId"), orgId))
					.collect();
			});

			expect(contacts).toHaveLength(1);
			expect(contacts[0]).toMatchObject({
				firstName: "John",
				lastName: "Doe",
				email: "john@acme.com",
				isPrimary: true,
			});
		});

		it("should create a client with properties array", async () => {
			const { orgId } = await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});

				return { orgId };
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			const results = await asUser.mutation(api.clients.bulkCreate, {
				clients: [
					{
						portalAccessId: crypto.randomUUID(),
						companyName: "Beta Inc",
						status: "lead",
						properties: [
							{
								streetAddress: "123 Main St",
								city: "Springfield",
								state: "IL",
								zipCode: "62701",
							},
						],
					},
				],
			});

			expect(results).toHaveLength(1);
			expect(results[0].success).toBe(true);

			// Verify property was created in DB
			const properties = await t.run(async (ctx) => {
				return await ctx.db
					.query("clientProperties")
					.filter((q) => q.eq(q.field("orgId"), orgId))
					.collect();
			});

			expect(properties).toHaveLength(1);
			expect(properties[0]).toMatchObject({
				streetAddress: "123 Main St",
				city: "Springfield",
				state: "IL",
				zipCode: "62701",
				isPrimary: true,
			});
		});

		it("should return warning when contact creation fails (missing lastName)", async () => {
			await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			const results = await asUser.mutation(api.clients.bulkCreate, {
				clients: [
					{
						portalAccessId: crypto.randomUUID(),
						companyName: "Gamma LLC",
						status: "active",
						contacts: [
							{
								firstName: "Jane",
								lastName: "", // empty = should produce warning
							},
						],
					},
				],
			});

			expect(results).toHaveLength(1);
			expect(results[0].success).toBe(true);
			expect(results[0].id).toBeDefined();
			expect(results[0].warnings).toBeDefined();
			expect(results[0].warnings!.length).toBeGreaterThan(0);
		});

		it("should return warning when property creation fails (missing required address fields)", async () => {
			await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			const results = await asUser.mutation(api.clients.bulkCreate, {
				clients: [
					{
						portalAccessId: crypto.randomUUID(),
						companyName: "Delta Corp",
						status: "active",
						properties: [
							{
								streetAddress: "456 Oak Ave",
								city: "",
								state: "",
								zipCode: "",
							},
						],
					},
				],
			});

			expect(results).toHaveLength(1);
			expect(results[0].success).toBe(true);
			expect(results[0].id).toBeDefined();
			expect(results[0].warnings).toBeDefined();
			expect(results[0].warnings!.length).toBeGreaterThan(0);
		});

		it("should handle empty or omitted contacts/properties arrays", async () => {
			await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			const results = await asUser.mutation(api.clients.bulkCreate, {
				clients: [
					{
						portalAccessId: crypto.randomUUID(),
						companyName: "No Subs 1",
						status: "active",
						contacts: [],
						properties: [],
					},
					{
						portalAccessId: crypto.randomUUID(),
						companyName: "No Subs 2",
						status: "lead",
						// contacts and properties omitted entirely
					},
				],
			});

			expect(results).toHaveLength(2);
			expect(results.every((r) => r.success)).toBe(true);
		});

		it("should accept community-page as leadSource", async () => {
			await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			const results = await asUser.mutation(api.clients.bulkCreate, {
				clients: [
					{
						portalAccessId: crypto.randomUUID(),
						companyName: "Community Client",
						status: "active",
						leadSource: "community-page",
					},
				],
			});

			expect(results).toHaveLength(1);
			expect(results[0].success).toBe(true);
		});
	});

	describe("listWithProjectCounts", () => {
		it("should return clients with project counts", async () => {
			const { userId, clientId } = await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});

				const clientId = await ctx.db.insert("clients", {
					orgId,
					companyName: "Test Client",
					status: "active",
				});

				// Create some projects for this client
				await ctx.db.insert("projects", {
					orgId,
					clientId,
					title: "Project 1",
					status: "in-progress",
					projectType: "one-off",
				});

				await ctx.db.insert("projects", {
					orgId,
					clientId,
					title: "Project 2",
					status: "planned",
					projectType: "one-off",
				});

				await ctx.db.insert("projects", {
					orgId,
					clientId,
					title: "Project 3",
					status: "completed",
					projectType: "one-off",
				});

				return { userId, clientId };
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			const clients = await asUser.query(api.clients.listWithProjectCounts, {});

			expect(clients).toHaveLength(1);
			expect(clients[0]).toMatchObject({
				name: "Test Client",
				activeProjects: 2, // Only in-progress and planned
				status: "Active",
			});
		});

		it("should include primary contact information", async () => {
			const { userId, clientId } = await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: "Test User",
					email: "test@example.com",
					image: "https://example.com/image.jpg",
					externalId: "user_123",
				});

				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: "org_123",
					name: "Test Org",
					ownerUserId: userId,
				});

				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});

				const clientId = await ctx.db.insert("clients", {
					orgId,
					companyName: "Test Client",
					status: "active",
				});

				// Create primary contact
				await ctx.db.insert("clientContacts", {
					clientId,
					orgId,
					firstName: "John",
					lastName: "Doe",
					email: "john@testclient.com",
					jobTitle: "CEO",
					isPrimary: true,
				});

				return { userId, clientId };
			});

			const asUser = t.withIdentity({
				subject: "user_123",
				activeOrgId: "org_123",
			});

			const clients = await asUser.query(api.clients.listWithProjectCounts, {});

			expect(clients).toHaveLength(1);
			expect(clients[0].primaryContact).toMatchObject({
				name: "John Doe",
				email: "john@testclient.com",
				jobTitle: "CEO",
			});
		});
	});

	describe("cleanupArchivedClients", () => {
		const DAY_MS = 24 * 60 * 60 * 1000;

		async function seedOrg(suffix: string) {
			return await t.run(async (ctx) => {
				const userId = await ctx.db.insert("users", {
					name: `User ${suffix}`,
					email: `user_${suffix}@example.com`,
					image: "https://example.com/image.jpg",
					externalId: `user_${suffix}`,
				});
				const orgId = await ctx.db.insert("organizations", {
					clerkOrganizationId: `org_${suffix}`,
					name: `Org ${suffix}`,
					ownerUserId: userId,
				});
				await ctx.db.insert("organizationMemberships", {
					orgId,
					userId,
					role: "admin",
				});
				return { orgId };
			});
		}

		async function seedClient(
			orgId: Id<"organizations">,
			companyName: string,
			overrides: { status?: string; archivedAt?: number } = {},
		) {
			return await t.run(async (ctx) =>
				ctx.db.insert("clients", {
					orgId,
					companyName,
					status: (overrides.status ?? "archived") as "archived" | "active",
					archivedAt: overrides.archivedAt,
					searchText: companyName.toLowerCase(),
				}),
			);
		}

		it("deletes only clients archived 7+ days ago, across every org", async () => {
			const { orgId: orgA } = await seedOrg("a");
			const { orgId: orgB } = await seedOrg("b");
			const now = Date.now();

			const staleA = await seedClient(orgA, "Stale A", {
				archivedAt: now - 8 * DAY_MS,
			});
			const staleB = await seedClient(orgB, "Stale B", {
				archivedAt: now - 30 * DAY_MS,
			});
			const freshA = await seedClient(orgA, "Fresh A", {
				archivedAt: now - 2 * DAY_MS,
			});
			const activeB = await seedClient(orgB, "Active B", {
				status: "active",
			});

			await t.mutation(internal.clients.cleanupArchivedClients, {});
			await t.finishAllScheduledFunctions(vi.runAllTimers);

			const survivors = await t.run(async (ctx) => ({
				staleA: await ctx.db.get(staleA),
				staleB: await ctx.db.get(staleB),
				freshA: await ctx.db.get(freshA),
				activeB: await ctx.db.get(activeB),
			}));

			expect(survivors.staleA).toBeNull();
			expect(survivors.staleB).toBeNull();
			expect(survivors.freshA).not.toBeNull();
			expect(survivors.activeB).not.toBeNull();
		});

		it("cascades the archived client's related records", async () => {
			const { orgId } = await seedOrg("cascade");
			const clientId = await seedClient(orgId, "Stale", {
				archivedAt: Date.now() - 10 * DAY_MS,
			});
			const contactId = await t.run(async (ctx) =>
				ctx.db.insert("clientContacts", {
					orgId,
					clientId,
					firstName: "Jane",
					lastName: "Doe",
					isPrimary: true,
					searchText: "jane doe",
				}),
			);

			await t.mutation(internal.clients.cleanupArchivedClients, {});
			await t.finishAllScheduledFunctions(vi.runAllTimers);

			const contact = await t.run(async (ctx) => ctx.db.get(contactId));
			expect(contact).toBeNull();
		});
	});
});
