import { convexTest } from "convex-test";
import { beforeEach, describe, expect, it } from "vitest";
import { api } from "./_generated/api";
import {
	createTestClient,
	createTestClientProperty,
	createTestIdentity,
	createTestOrg,
	createTestProject,
} from "./test.helpers";
import { setupConvexTest } from "./test.setup";

describe("Projects", () => {
	let t: ReturnType<typeof convexTest>;

	beforeEach(() => {
		t = setupConvexTest();
	});

	describe("create", () => {
		it("should create a project with valid data", async () => {
			const { orgId, clientId, clerkUserId, clerkOrgId } = await t.run(
				async (ctx) => {
					const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
					const clientId = await createTestClient(ctx, orgId);
					return { orgId, clientId, clerkUserId, clerkOrgId };
				},
			);

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			const projectId = await asUser.mutation(api.projects.create, {
				title: "Test Project",
				description: "A test project description",
				clientId,
				status: "planned",
				projectType: "one-off",
			});

			expect(projectId).toBeDefined();

			const project = await asUser.query(api.projects.get, { id: projectId });
			expect(project).toMatchObject({
				title: "Test Project",
				description: "A test project description",
				status: "planned",
				projectType: "one-off",
				clientId,
				orgId,
			});
		});

		it("should create a project with minimal required fields", async () => {
			const { clientId, clerkUserId, clerkOrgId } = await t.run(async (ctx) => {
				const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
				const clientId = await createTestClient(ctx, orgId);
				return { clientId, clerkUserId, clerkOrgId };
			});

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			const projectId = await asUser.mutation(api.projects.create, {
				title: "Minimal Project",
				clientId,
				status: "planned",
				projectType: "one-off",
			});

			expect(projectId).toBeDefined();
		});

		it("should throw error for empty title", async () => {
			const { clientId, clerkUserId, clerkOrgId } = await t.run(async (ctx) => {
				const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
				const clientId = await createTestClient(ctx, orgId);
				return { clientId, clerkUserId, clerkOrgId };
			});

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			await expect(
				asUser.mutation(api.projects.create, {
					title: "",
					clientId,
					status: "planned",
					projectType: "one-off",
				}),
			).rejects.toThrowError();
		});

		it("should create a recurring project", async () => {
			const { clientId, clerkUserId, clerkOrgId } = await t.run(async (ctx) => {
				const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
				const clientId = await createTestClient(ctx, orgId);
				return { clientId, clerkUserId, clerkOrgId };
			});

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			const projectId = await asUser.mutation(api.projects.create, {
				title: "Recurring Project",
				clientId,
				status: "in-progress",
				projectType: "recurring",
			});

			const project = await asUser.query(api.projects.get, { id: projectId });
			expect(project?.projectType).toBe("recurring");
		});
	});

	describe("list", () => {
		it("should return empty array when no projects exist", async () => {
			const { clerkUserId, clerkOrgId } = await t.run(async (ctx) => {
				const { clerkUserId, clerkOrgId } = await createTestOrg(ctx);
				return { clerkUserId, clerkOrgId };
			});

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			const projects = await asUser.query(api.projects.list, {});
			expect(projects).toEqual([]);
		});

		it("should return all projects for organization", async () => {
			const { orgId, clientId, clerkUserId, clerkOrgId } = await t.run(
				async (ctx) => {
					const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
					const clientId = await createTestClient(ctx, orgId);
					await createTestProject(ctx, orgId, clientId, { title: "Project 1" });
					await createTestProject(ctx, orgId, clientId, { title: "Project 2" });
					await createTestProject(ctx, orgId, clientId, { title: "Project 3" });
					return { orgId, clientId, clerkUserId, clerkOrgId };
				},
			);

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			const projects = await asUser.query(api.projects.list, {});
			expect(projects).toHaveLength(3);
		});

		it("should filter projects by status", async () => {
			const { orgId, clientId, clerkUserId, clerkOrgId } = await t.run(
				async (ctx) => {
					const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
					const clientId = await createTestClient(ctx, orgId);
					await createTestProject(ctx, orgId, clientId, {
						title: "Planned",
						status: "planned",
					});
					await createTestProject(ctx, orgId, clientId, {
						title: "In Progress",
						status: "in-progress",
					});
					await createTestProject(ctx, orgId, clientId, {
						title: "Completed",
						status: "completed",
					});
					return { orgId, clientId, clerkUserId, clerkOrgId };
				},
			);

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			const inProgressProjects = await asUser.query(api.projects.list, {
				status: "in-progress",
			});
			expect(inProgressProjects).toHaveLength(1);
			expect(inProgressProjects[0].title).toBe("In Progress");
		});

		it("should filter projects by client", async () => {
			const { orgId, clientId1, clientId2, clerkUserId, clerkOrgId } =
				await t.run(async (ctx) => {
					const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
					const clientId1 = await createTestClient(ctx, orgId, {
						companyName: "Client 1",
					});
					const clientId2 = await createTestClient(ctx, orgId, {
						companyName: "Client 2",
					});
					await createTestProject(ctx, orgId, clientId1, {
						title: "Client 1 Project",
					});
					await createTestProject(ctx, orgId, clientId2, {
						title: "Client 2 Project A",
					});
					await createTestProject(ctx, orgId, clientId2, {
						title: "Client 2 Project B",
					});
					return { orgId, clientId1, clientId2, clerkUserId, clerkOrgId };
				});

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			const client2Projects = await asUser.query(api.projects.list, {
				clientId: clientId2,
			});
			expect(client2Projects).toHaveLength(2);
		});
	});

	describe("update", () => {
		// TODO: Re-enable after fixing async event emission transaction issue
		it.skip("should update project fields", async () => {
			const { clientId, clerkUserId, clerkOrgId } = await t.run(async (ctx) => {
				const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
				const clientId = await createTestClient(ctx, orgId);
				return { clientId, clerkUserId, clerkOrgId };
			});

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			// Create via API to properly initialize aggregates
			const projectId = await asUser.mutation(api.projects.create, {
				title: "Original Title",
				clientId,
				status: "planned",
				projectType: "one-off",
			});

			await asUser.mutation(api.projects.update, {
				id: projectId,
				title: "Updated Title",
				description: "New description",
				status: "in-progress",
			});

			const project = await asUser.query(api.projects.get, { id: projectId });
			expect(project).toMatchObject({
				title: "Updated Title",
				description: "New description",
				status: "in-progress",
			});
		});

		// TODO: Re-enable after fixing async event emission transaction issue
		it.skip("should mark project as completed", async () => {
			const { clientId, clerkUserId, clerkOrgId } = await t.run(async (ctx) => {
				const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
				const clientId = await createTestClient(ctx, orgId);
				return { clientId, clerkUserId, clerkOrgId };
			});

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			// Create via API to properly initialize aggregates
			const projectId = await asUser.mutation(api.projects.create, {
				title: "Test Project",
				clientId,
				status: "in-progress",
				projectType: "one-off",
			});

			await asUser.mutation(api.projects.update, {
				id: projectId,
				status: "completed",
			});

			const project = await asUser.query(api.projects.get, { id: projectId });
			expect(project?.status).toBe("completed");
		});
	});

	describe("propertyId", () => {
		// Coverage for propertyId threading through projects.create/update and
		// validatePropertyClientAccess (lib/crud.ts): property must exist, belong
		// to the caller's org, and its clientId must match the effective clientId.

		it("create with a valid propertyId round-trips via get", async () => {
			const { clientId, propertyId, clerkUserId, clerkOrgId } = await t.run(
				async (ctx) => {
					const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
					const clientId = await createTestClient(ctx, orgId);
					const propertyId = await createTestClientProperty(
						ctx,
						orgId,
						clientId,
					);
					return { clientId, propertyId, clerkUserId, clerkOrgId };
				},
			);

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			const projectId = await asUser.mutation(api.projects.create, {
				title: "Project With Property",
				clientId,
				propertyId,
				status: "planned",
				projectType: "one-off",
			});

			const project = await asUser.query(api.projects.get, { id: projectId });
			expect(project?.propertyId).toEqual(propertyId);
		});

		it("create with a propertyId belonging to a different client throws", async () => {
			const { clientId, propertyId, clerkUserId, clerkOrgId } = await t.run(
				async (ctx) => {
					const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
					const clientId = await createTestClient(ctx, orgId);
					const otherClientId = await createTestClient(ctx, orgId, {
						companyName: "Other Client",
					});
					const propertyId = await createTestClientProperty(
						ctx,
						orgId,
						otherClientId,
					);
					return { clientId, propertyId, clerkUserId, clerkOrgId };
				},
			);

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			await expect(
				asUser.mutation(api.projects.create, {
					title: "Project With Mismatched Property",
					clientId,
					propertyId,
					status: "planned",
					projectType: "one-off",
				}),
			).rejects.toThrow(/does not belong to the selected client/);
		});

		it("update setting a valid propertyId persists", async () => {
			const { projectId, propertyId, clerkUserId, clerkOrgId } = await t.run(
				async (ctx) => {
					const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
					const clientId = await createTestClient(ctx, orgId);
					const propertyId = await createTestClientProperty(
						ctx,
						orgId,
						clientId,
					);
					const projectId = await createTestProject(ctx, orgId, clientId);
					return { projectId, propertyId, clerkUserId, clerkOrgId };
				},
			);

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			await asUser.mutation(api.projects.update, {
				id: projectId,
				propertyId,
			});

			const project = await asUser.query(api.projects.get, { id: projectId });
			expect(project?.propertyId).toEqual(propertyId);
		});

		it("update changing clientId while the existing propertyId belongs to the old client throws", async () => {
			const { projectId, newClientId, clerkUserId, clerkOrgId } = await t.run(
				async (ctx) => {
					const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
					const oldClientId = await createTestClient(ctx, orgId, {
						companyName: "Old Client",
					});
					const newClientId = await createTestClient(ctx, orgId, {
						companyName: "New Client",
					});
					const propertyId = await createTestClientProperty(
						ctx,
						orgId,
						oldClientId,
					);
					const projectId = await createTestProject(ctx, orgId, oldClientId);
					await ctx.db.patch(projectId, { propertyId });
					return { projectId, newClientId, clerkUserId, clerkOrgId };
				},
			);

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			await expect(
				asUser.mutation(api.projects.update, {
					id: projectId,
					clientId: newClientId,
				}),
			).rejects.toThrow(/does not belong to the selected client/);
		});
	});

	describe("remove", () => {
		it("should delete a project", async () => {
			const { clientId, clerkUserId, clerkOrgId } = await t.run(async (ctx) => {
				const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
				const clientId = await createTestClient(ctx, orgId);
				return { clientId, clerkUserId, clerkOrgId };
			});

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			// Create via API to properly initialize aggregates
			const projectId = await asUser.mutation(api.projects.create, {
				title: "To Delete",
				clientId,
				status: "planned",
				projectType: "one-off",
			});

			await asUser.mutation(api.projects.remove, { id: projectId });

			const project = await asUser.query(api.projects.get, { id: projectId });
			expect(project).toBeNull();
		});

		it("should throw error when deleting non-existent project", async () => {
			const { clerkUserId, clerkOrgId, fakeProjectId } = await t.run(
				async (ctx) => {
					const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
					const clientId = await createTestClient(ctx, orgId);
					// Create and immediately delete to get a "valid" but non-existent ID
					const projectId = await createTestProject(ctx, orgId, clientId);
					await ctx.db.delete(projectId);
					return { clerkUserId, clerkOrgId, fakeProjectId: projectId };
				},
			);

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			await expect(
				asUser.mutation(api.projects.remove, { id: fakeProjectId }),
			).rejects.toThrowError();
		});
	});

	describe("getStats", () => {
		it("should return correct project statistics", async () => {
			const { clerkUserId, clerkOrgId } = await t.run(async (ctx) => {
				const { orgId, clerkUserId, clerkOrgId } = await createTestOrg(ctx);
				const clientId = await createTestClient(ctx, orgId);

				// Create projects with different statuses
				await createTestProject(ctx, orgId, clientId, { status: "planned" });
				await createTestProject(ctx, orgId, clientId, { status: "planned" });
				await createTestProject(ctx, orgId, clientId, {
					status: "in-progress",
				});
				await createTestProject(ctx, orgId, clientId, { status: "completed" });
				await createTestProject(ctx, orgId, clientId, { status: "cancelled" });

				return { clerkUserId, clerkOrgId };
			});

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			const stats = await asUser.query(api.projects.getStats, {});

			expect(stats.total).toBe(5);
			expect(stats.byStatus.planned).toBe(2);
			expect(stats.byStatus["in-progress"]).toBe(1);
			expect(stats.byStatus.completed).toBe(1);
			expect(stats.byStatus.cancelled).toBe(1);
		});

		it("should return zero stats for empty organization", async () => {
			const { clerkUserId, clerkOrgId } = await t.run(async (ctx) => {
				const { clerkUserId, clerkOrgId } = await createTestOrg(ctx);
				return { clerkUserId, clerkOrgId };
			});

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			const stats = await asUser.query(api.projects.getStats, {});

			expect(stats.total).toBe(0);
		});
	});

	describe("organization isolation", () => {
		it("should not return projects from other organizations", async () => {
			const { clerkUserId1, clerkOrgId1, clerkOrgId2 } = await t.run(
				async (ctx) => {
					// Create first org with a project
					const {
						orgId: orgId1,
						clerkUserId,
						clerkOrgId,
					} = await createTestOrg(ctx, {
						clerkUserId: "user_1",
						clerkOrgId: "org_1",
					});
					const clientId1 = await createTestClient(ctx, orgId1);
					await createTestProject(ctx, orgId1, clientId1, {
						title: "Org 1 Project",
					});

					// Create second org with a project
					const {
						orgId: orgId2,
						clerkUserId: clerkUserId2,
						clerkOrgId: clerkOrgId2,
					} = await createTestOrg(ctx, {
						clerkUserId: "user_2",
						clerkOrgId: "org_2",
					});
					const clientId2 = await createTestClient(ctx, orgId2);
					await createTestProject(ctx, orgId2, clientId2, {
						title: "Org 2 Project",
					});

					return {
						clerkUserId1: clerkUserId,
						clerkOrgId1: clerkOrgId,
						clerkOrgId2,
					};
				},
			);

			// User from org 1 should only see org 1's projects
			const asUser1 = t.withIdentity(
				createTestIdentity(clerkUserId1, clerkOrgId1),
			);

			const projects = await asUser1.query(api.projects.list, {});
			expect(projects).toHaveLength(1);
			expect(projects[0].title).toBe("Org 1 Project");
		});

		it("get returns null for a project id from another organization", async () => {
			const { clerkUserId1, clerkOrgId1, org2ProjectId } = await t.run(
				async (ctx) => {
					const { clerkUserId, clerkOrgId } = await createTestOrg(ctx, {
						clerkUserId: "user_1",
						clerkOrgId: "org_1",
					});

					const { orgId: orgId2 } = await createTestOrg(ctx, {
						clerkUserId: "user_2",
						clerkOrgId: "org_2",
					});
					const clientId2 = await createTestClient(ctx, orgId2);
					const org2ProjectId = await createTestProject(
						ctx,
						orgId2,
						clientId2,
						{
							title: "Org 2 Project",
						},
					);

					return {
						clerkUserId1: clerkUserId,
						clerkOrgId1: clerkOrgId,
						org2ProjectId,
					};
				},
			);

			const asUser1 = t.withIdentity(
				createTestIdentity(clerkUserId1, clerkOrgId1),
			);

			const project = await asUser1.query(api.projects.get, {
				id: org2ProjectId,
			});
			expect(project).toBeNull();
		});
	});

	describe("list ordering", () => {
		it("returns projects in ascending creation order (pinned by mobile)", async () => {
			const { clerkUserId, clerkOrgId } = await t.run(async (ctx) => {
				const org = await createTestOrg(ctx);
				const clientId = await createTestClient(ctx, org.orgId);
				for (const title of ["first", "second", "third"]) {
					await createTestProject(ctx, org.orgId, clientId, { title });
				}
				return org;
			});

			const asUser = t.withIdentity(
				createTestIdentity(clerkUserId, clerkOrgId),
			);

			const projects = await asUser.query(api.projects.list, {});
			expect(projects.map((p) => p.title)).toEqual([
				"first",
				"second",
				"third",
			]);
		});
	});
});
