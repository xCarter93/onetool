import { ConvexError, v } from "convex/values";
import { Doc, Id } from "./_generated/dataModel";
import { MutationCtx, QueryCtx, query } from "./_generated/server";
import {
	emitRecordCreatedEvent,
	emitRecordUpdatedEvent,
	emitStatusChangeEvent,
} from "./eventBus";
import { ActivityHelpers } from "./lib/activities";
import { getCurrentUserOrgId } from "./lib/auth";
import {
	filterUndefined,
	requireUpdates,
	validateParentAccess,
	validatePropertyClientAccess,
} from "./lib/crud";
import {
	optionalUserQuery,
	type UserMutationCtx,
	userMutation,
} from "./lib/factories";
import { requireMembership } from "./lib/memberships";
import { assertExpectedValues, withReceipt } from "./lib/mutationReceipts";
import {
	filterActiveScheduledItems,
	isSuppressedRecurringProject,
} from "./lib/projectSchedule";
import { emptyListResult } from "./lib/queries";
import { DateUtils } from "./lib/shared";
import { mutation } from "./lib/triggers";

/**
 * Task/Schedule operations
 *
 * Uses shared CRUD utilities from lib/crud.ts for consistent patterns.
 * Entity-specific business logic (like scheduling, status transitions,
 * project associations, recurring tasks) remains here.
 */

// ============================================================================
// Local Helper Functions (entity-specific logic only)
// ============================================================================

// Define specific types for task operations
type TaskDocument = Doc<"tasks">;
type TaskId = Id<"tasks">;

/**
 * Validate client access (wrapper for shared utility)
 */
async function validateClientAccess(
	ctx: QueryCtx | MutationCtx,
	clientId: Id<"clients">,
	existingOrgId?: Id<"organizations">,
): Promise<void> {
	await validateParentAccess(ctx, "clients", clientId, "Client", existingOrgId);
}

/**
 * Validate project access (wrapper for shared utility)
 */
async function validateProjectAccess(
	ctx: QueryCtx | MutationCtx,
	projectId: Id<"projects">,
	existingOrgId?: Id<"organizations">,
): Promise<void> {
	await validateParentAccess(
		ctx,
		"projects",
		projectId,
		"Project",
		existingOrgId,
	);
}

/**
 * Validate user exists and belongs to user's org (if provided)
 * Note: This validation is task-specific due to membership check
 */
async function validateUserAccess(
	ctx: QueryCtx | MutationCtx,
	userId: Id<"users">,
	existingOrgId?: Id<"organizations">,
): Promise<void> {
	const userOrgId = existingOrgId ?? (await getCurrentUserOrgId(ctx));
	const user = await ctx.db.get(userId);

	if (!user) {
		throw new Error("User not found");
	}

	await requireMembership(ctx, userId, userOrgId);
}

/**
 * Generate recurring task dates based on frequency and end date
 * Note: Expects timestamps already normalized to UTC midnight from frontend
 */
function generateRecurringTaskDates(
	startDate: number,
	frequency: "daily" | "weekly" | "monthly" | "yearly",
	endDate: number,
): number[] {
	const dates: number[] = [];
	const current = new Date(startDate);
	const end = new Date(endDate);

	// Dates should already be normalized to UTC midnight from frontend
	// Just iterate through them without further normalization
	while (current <= end) {
		dates.push(current.getTime());

		// Move to next occurrence based on frequency
		switch (frequency) {
			case "daily":
				current.setUTCDate(current.getUTCDate() + 1);
				break;
			case "weekly":
				current.setUTCDate(current.getUTCDate() + 7);
				break;
			case "monthly":
				current.setUTCMonth(current.getUTCMonth() + 1);
				break;
			case "yearly":
				current.setUTCFullYear(current.getUTCFullYear() + 1);
				break;
		}
	}

	return dates;
}

/**
 * Create a task with automatic orgId assignment
 */
async function createTaskWithOrg(
	ctx: UserMutationCtx,
	data: Omit<Doc<"tasks">, "_id" | "_creationTime" | "orgId"> & {
		parentTaskId?: Id<"tasks">;
	},
): Promise<Id<"tasks">> {
	// For external tasks (or untyped legacy tasks), validate client access
	const taskType = data.type || "external"; // Default to external for backward compatibility
	if (taskType === "external") {
		if (!data.clientId) {
			throw new Error("External tasks require a client");
		}
		await validateClientAccess(ctx, data.clientId, ctx.orgId);
	}

	// Validate project access if provided
	if (data.projectId) {
		await validateProjectAccess(ctx, data.projectId, ctx.orgId);
	}

	// Validate property belongs to the task's client if provided
	if (data.propertyId) {
		await validatePropertyClientAccess(
			ctx,
			data.propertyId,
			data.clientId,
			ctx.orgId,
		);
	}

	// Validate assignee if provided
	if (data.assigneeUserId) {
		await validateUserAccess(ctx, data.assigneeUserId, ctx.orgId);
	}

	const taskData = {
		...data,
		orgId: ctx.orgId,
		createdByUserId: ctx.user._id,
	};

	return await ctx.db.insert("tasks", taskData);
}

/**
 * Update a task with validation
 */
async function updateTaskWithValidation(
	ctx: UserMutationCtx,
	id: Id<"tasks">,
	updates: Partial<Doc<"tasks">>,
): Promise<void> {
	// Validate task exists and belongs to user's org
	const existingTask = await ctx.orgEntity("tasks", id);

	// Determine task type (use updated type if provided, otherwise use existing)
	const taskType =
		updates.type !== undefined ? updates.type : existingTask.type || "external";

	// For external tasks, validate client
	if (taskType === "external") {
		// If changing to external, must have a client
		const clientId =
			updates.clientId !== undefined ? updates.clientId : existingTask.clientId;
		if (!clientId) {
			throw new Error("External tasks require a client");
		}
		// Validate new client if being updated
		if (updates.clientId) {
			await validateClientAccess(ctx, updates.clientId, ctx.orgId);
		}
	}

	// Validate new project if being updated
	if (updates.projectId) {
		await validateProjectAccess(ctx, updates.projectId, ctx.orgId);
	}

	// Validate property against the effective client (either may be changing)
	const effectivePropertyId =
		updates.propertyId !== undefined
			? updates.propertyId
			: existingTask.propertyId;
	if (effectivePropertyId) {
		const effectiveClientId =
			updates.clientId !== undefined ? updates.clientId : existingTask.clientId;
		await validatePropertyClientAccess(
			ctx,
			effectivePropertyId,
			effectiveClientId,
			ctx.orgId,
		);
	}

	// Validate new assignee if being updated
	if (updates.assigneeUserId) {
		await validateUserAccess(ctx, updates.assigneeUserId, ctx.orgId);
	}

	// Update the task
	await ctx.db.patch(id, updates);
}

/**
 * One-directional: mark this task's stop visited on any daily route for its
 * date. Never called on un-completion, so stops never revert.
 */
async function markTaskStopsVisited(
	ctx: UserMutationCtx,
	orgId: Id<"organizations">,
	task: TaskDocument,
): Promise<void> {
	if (task.date === undefined) return;

	const sameDay = await ctx.db
		.query("routes")
		.withIndex("by_org_date", (q) => q.eq("orgId", orgId).eq("date", task.date))
		.collect();
	const dailyRoutes = sameDay.filter((r) => r.kind === "daily");

	for (const route of dailyRoutes) {
		let changed = false;
		const stops = route.stops.map((s) => {
			if (s.taskId === task._id && s.status !== "visited") {
				changed = true;
				return { ...s, status: "visited" as const, visitedAt: Date.now() };
			}
			return s;
		});
		if (changed) {
			await ctx.db.patch(route._id, { stops });
		}
	}
}

// Interface for task statistics
interface TaskStats {
	total: number;
	byStatus: {
		pending: number;
		inProgress: number;
		completed: number;
		cancelled: number;
	};
	todayTasks: number;
	overdue: number;
	thisWeek: number;
	recurring: number;
}

function createEmptyTaskStats(): TaskStats {
	return {
		total: 0,
		byStatus: {
			pending: 0,
			inProgress: 0,
			completed: 0,
			cancelled: 0,
		},
		todayTasks: 0,
		overdue: 0,
		thisWeek: 0,
		recurring: 0,
	};
}

// ============================================================================
// Queries
// ============================================================================

/**
 * Get all tasks for the current user's organization
 */
export const list = optionalUserQuery({
	args: {
		status: v.optional(
			v.union(
				v.literal("pending"),
				v.literal("in-progress"),
				v.literal("completed"),
				v.literal("cancelled"),
			),
		),
		clientId: v.optional(v.id("clients")),
		projectId: v.optional(v.id("projects")),
		assigneeUserId: v.optional(v.id("users")),
		dateFrom: v.optional(v.number()),
		dateTo: v.optional(v.number()),
	},
	handler: async (ctx, args): Promise<TaskDocument[]> => {
		const orgId = ctx.orgId;
		if (!orgId) return emptyListResult();
		await ctx.requireLevel("tasks", "view");

		let tasks: TaskDocument[];

		// Start with the most specific query available
		if (args.assigneeUserId) {
			// validateUserAccess only proves the assignee is a member of this org;
			// the product supports multi-org users, so the index must carry orgId
			// or their tasks in every other tenant come back too.
			await validateUserAccess(ctx, args.assigneeUserId, orgId);
			tasks = await ctx.db
				.query("tasks")
				.withIndex("by_org_assignee", (q) =>
					q.eq("orgId", orgId).eq("assigneeUserId", args.assigneeUserId),
				)
				.collect();
		} else if (args.projectId) {
			await validateProjectAccess(ctx, args.projectId, orgId);
			tasks = await ctx.db
				.query("tasks")
				.withIndex("by_project", (q) => q.eq("projectId", args.projectId))
				.collect();
		} else if (args.clientId) {
			await validateClientAccess(ctx, args.clientId, orgId);
			tasks = await ctx.db
				.query("tasks")
				.withIndex("by_client", (q) => q.eq("clientId", args.clientId!))
				.collect();
		} else if (args.dateFrom && args.dateTo) {
			tasks = await ctx.db
				.query("tasks")
				.withIndex("by_date", (q) =>
					q
						.eq("orgId", orgId)
						.gte("date", args.dateFrom!)
						.lte("date", args.dateTo!),
				)
				.collect();
		} else {
			tasks = await ctx.db
				.query("tasks")
				.withIndex("by_org", (q) => q.eq("orgId", orgId))
				.collect();
		}

		// Apply additional filters
		if (args.status) {
			tasks = tasks.filter((task) => task.status === args.status);
		}

		if (args.clientId && !args.assigneeUserId && !args.projectId) {
			tasks = tasks.filter((task) => task.clientId === args.clientId);
		}

		if (args.projectId && !args.assigneeUserId) {
			tasks = tasks.filter((task) => task.projectId === args.projectId);
		}

		// Entity-filter branches above skip the by_date index, so apply the
		// date range here too.
		if (args.dateFrom && args.dateTo) {
			tasks = tasks.filter(
				(task) => task.date >= args.dateFrom! && task.date <= args.dateTo!,
			);
		}

		tasks = await ctx.scopedToActor(
			"tasks",
			tasks,
			(task) => task.assigneeUserId,
		);

		// Sort by date
		return tasks.sort((a, b) => a.date - b.date);
	},
});

/**
 * Get a specific task by ID
 */
export const get = optionalUserQuery({
	args: { id: v.id("tasks") },
	handler: async (ctx, args): Promise<TaskDocument | null> => {
		if (!ctx.orgId) return null;
		await ctx.requireLevel("tasks", "view");
		let task: TaskDocument;
		try {
			task = await ctx.orgEntity("tasks", args.id);
		} catch (error) {
			if (
				error instanceof Error &&
				error.message.startsWith("Entity not found in tasks:")
			) {
				return null;
			}
			throw error;
		}

		const visibleTasks = await ctx.scopedToActor(
			"tasks",
			[task],
			(item) => item.assigneeUserId,
		);
		if (visibleTasks.length === 0) return null;

		return task;
	},
});

// ============================================================================
// Mutations
// ============================================================================

/**
 * Create a new task
 */
export const create = userMutation({
	args: {
		clientId: v.optional(v.id("clients")),
		projectId: v.optional(v.id("projects")),
		propertyId: v.optional(v.id("clientProperties")),
		type: v.optional(v.union(v.literal("internal"), v.literal("external"))),
		title: v.string(),
		description: v.optional(v.string()),
		date: v.number(),
		startTime: v.optional(v.string()),
		endTime: v.optional(v.string()),
		assigneeUserId: v.optional(v.id("users")),
		status: v.union(
			v.literal("pending"),
			v.literal("in-progress"),
			v.literal("completed"),
			v.literal("cancelled"),
		),
		repeat: v.optional(
			v.union(
				v.literal("none"),
				v.literal("daily"),
				v.literal("weekly"),
				v.literal("monthly"),
				v.literal("yearly"),
			),
		),
		repeatUntil: v.optional(v.number()),
	},
	handler: async (ctx, args): Promise<TaskId> => {
		await ctx.requireLevel("tasks", "modify");

		let assigneeUserId = args.assigneeUserId;
		if (
			!(await ctx.hasAllRecords("tasks")) &&
			args.assigneeUserId === undefined
		) {
			// scoped users own what they create (PRD §3.2)
			assigneeUserId = ctx.user._id;
		}
		args = { ...args, assigneeUserId };

		// Validate title is not empty
		if (!args.title.trim()) {
			throw new Error("Task title is required");
		}

		// Default to external type for backward compatibility
		const taskType = args.type || "external";

		// Validate client requirement for external tasks
		if (taskType === "external" && !args.clientId) {
			throw new Error("External tasks require a client");
		}

		// Validate time format if provided
		if (
			args.startTime &&
			!/^([01]?[0-9]|2[0-3]):[0-5][0-9]$/.test(args.startTime)
		) {
			throw new Error("Invalid start time format. Use HH:MM format");
		}

		if (
			args.endTime &&
			!/^([01]?[0-9]|2[0-3]):[0-5][0-9]$/.test(args.endTime)
		) {
			throw new Error("Invalid end time format. Use HH:MM format");
		}

		// Validate time logic
		if (args.startTime && args.endTime && args.startTime >= args.endTime) {
			throw new Error("End time must be after start time");
		}

		// Validate repeat logic
		if (args.repeat && args.repeat !== "none" && !args.repeatUntil) {
			throw new Error("Repeat end date is required for recurring tasks");
		}

		if (args.repeatUntil && (!args.repeat || args.repeat === "none")) {
			throw new Error(
				"Repeat frequency is required when repeat end date is set",
			);
		}

		if (args.repeatUntil && args.repeatUntil <= args.date) {
			throw new Error("Repeat end date must be after task date");
		}

		// If recurring task with end date, generate all instances immediately
		if (args.repeat && args.repeat !== "none" && args.repeatUntil) {
			const dates = generateRecurringTaskDates(
				args.date,
				args.repeat,
				args.repeatUntil,
			);

			// Create parent task with the first normalized date
			const parentTaskId = await createTaskWithOrg(ctx, {
				...args,
				date: dates[0], // Use normalized first date
			});

			// Get the parent task for activity logging
			const parentTask = await ctx.db.get(parentTaskId);
			if (parentTask) {
				await ActivityHelpers.taskCreated(ctx, parentTask as TaskDocument);
				await emitRecordCreatedEvent(
					ctx,
					parentTask.orgId,
					"task",
					parentTask._id,
					"tasks.create",
				);
			}

			// Create child tasks for remaining occurrences
			for (let i = 1; i < dates.length; i++) {
				await createTaskWithOrg(ctx, {
					...args,
					date: dates[i],
					parentTaskId: parentTaskId, // Link to parent
				});
			}

			return parentTaskId;
		}

		// Single task or recurring without end date
		const taskId = await createTaskWithOrg(ctx, args);

		// Get the created task for activity logging
		const task = await ctx.db.get(taskId);
		if (task) {
			await ActivityHelpers.taskCreated(ctx, task as TaskDocument);
			await emitRecordCreatedEvent(
				ctx,
				task.orgId,
				"task",
				task._id,
				"tasks.create",
			);
		}

		return taskId;
	},
});

/**
 * Update a task
 */
export const update = userMutation({
	args: {
		id: v.id("tasks"),
		clientId: v.optional(v.id("clients")),
		projectId: v.optional(v.id("projects")),
		propertyId: v.optional(v.id("clientProperties")),
		type: v.optional(v.union(v.literal("internal"), v.literal("external"))),
		title: v.optional(v.string()),
		description: v.optional(v.string()),
		date: v.optional(v.number()),
		startTime: v.optional(v.string()),
		endTime: v.optional(v.string()),
		assigneeUserId: v.optional(v.id("users")),
		status: v.optional(
			v.union(
				v.literal("pending"),
				v.literal("in-progress"),
				v.literal("completed"),
				v.literal("cancelled"),
			),
		),
		repeat: v.optional(
			v.union(
				v.literal("none"),
				v.literal("daily"),
				v.literal("weekly"),
				v.literal("monthly"),
				v.literal("yearly"),
			),
		),
		repeatUntil: v.optional(v.number()),
		// Offline sync (PRD-mobile-offline §4.6, §3.5) — both additive/optional.
		idempotencyKey: v.optional(v.string()),
		expectedValues: v.optional(v.record(v.string(), v.any())),
	},
	handler: async (ctx, args): Promise<TaskId> => {
		await ctx.requireLevel("tasks", "modify");

		const { id, idempotencyKey, expectedValues, ...updates } = args;

		return withReceipt(ctx, idempotencyKey, "tasks.update", args, async () => {
			// Validate title is not empty if being updated
			if (updates.title !== undefined && !updates.title.trim()) {
				throw new Error("Task title cannot be empty");
			}

			// Validate time format if provided
			if (
				updates.startTime &&
				!/^([01]?[0-9]|2[0-3]):[0-5][0-9]$/.test(updates.startTime)
			) {
				throw new Error("Invalid start time format. Use HH:MM format");
			}

			if (
				updates.endTime &&
				!/^([01]?[0-9]|2[0-3]):[0-5][0-9]$/.test(updates.endTime)
			) {
				throw new Error("Invalid end time format. Use HH:MM format");
			}

			// Filter and validate updates
			const filteredUpdates = filterUndefined(updates);
			requireUpdates(filteredUpdates);

			// Get current task for validation
			const currentTask = await ctx.orgEntity("tasks", id);
			await ctx.requireRecordScope(
				"tasks",
				() => currentTask.assigneeUserId === ctx.user._id,
			);
			assertExpectedValues(
				currentTask as unknown as Record<string, unknown>,
				expectedValues,
			);
			const oldStatus = currentTask.status;
			if (
				currentTask.projectId &&
				filteredUpdates.status !== undefined &&
				filteredUpdates.status !== "cancelled"
			) {
				const project = await ctx.db.get(currentTask.projectId);
				if (project && isSuppressedRecurringProject(project)) {
					throw new Error(
						"Tasks on a suspended recurring project cannot be activated",
					);
				}
			}

			// Validate time logic with current or updated values
			const startTime =
				(filteredUpdates.startTime as string | undefined) ??
				currentTask.startTime;
			const endTime =
				(filteredUpdates.endTime as string | undefined) ?? currentTask.endTime;

			if (startTime && endTime && startTime >= endTime) {
				throw new Error("End time must be after start time");
			}

			// Check if task is being completed
			const wasCompleted = currentTask.status === "completed";
			const isBeingCompleted =
				filteredUpdates.status === "completed" && !wasCompleted;

			// If being completed, set completion time
			if (isBeingCompleted) {
				(filteredUpdates as Partial<TaskDocument>).completedAt = Date.now();
			}

			await updateTaskWithValidation(
				ctx,
				id,
				filteredUpdates as Partial<TaskDocument>,
			);

			// Get updated task for activity logging
			const task = await ctx.db.get(id);
			if (task) {
				if (isBeingCompleted) {
					await ActivityHelpers.taskCompleted(ctx, task as TaskDocument);
					await markTaskStopsVisited(ctx, task.orgId, task as TaskDocument);
				}

				// Emit status change event if status changed
				if (args.status && args.status !== oldStatus) {
					await emitStatusChangeEvent(
						ctx,
						task.orgId,
						"task",
						task._id,
						oldStatus,
						args.status,
						"tasks.update",
					);
				}

				await emitRecordUpdatedEvent(
					ctx,
					task.orgId,
					"task",
					task._id,
					Object.keys(filteredUpdates).filter((key) => key !== "updatedAt"),
					"tasks.update",
				);
			}

			return id;
		});
	},
});

/**
 * Mark a task as completed
 */
export const complete = userMutation({
	args: {
		id: v.id("tasks"),
		idempotencyKey: v.optional(v.string()),
	},
	handler: async (ctx, args): Promise<TaskId> => {
		await ctx.requireLevel("tasks", "modify");

		return withReceipt(
			ctx,
			args.idempotencyKey,
			"tasks.complete",
			args,
			async () => {
				const task = await ctx.orgEntity("tasks", args.id);
				await ctx.requireRecordScope(
					"tasks",
					() => task.assigneeUserId === ctx.user._id,
				);

				if (task.status === "completed") {
					throw new ConvexError({
						code: "CONFLICT",
						reason: "TASK_ALREADY_COMPLETED",
						message: "Task is already completed",
					});
				}
				if (task.projectId) {
					const project = await ctx.db.get(task.projectId);
					if (project && isSuppressedRecurringProject(project)) {
						throw new ConvexError({
							code: "RECURRING_PROJECT_SUSPENDED",
							message:
								"Tasks on a suspended recurring project cannot be completed",
						});
					}
				}

				const oldStatus = task.status;

				await ctx.db.patch(args.id, {
					status: "completed",
					completedAt: Date.now(),
				});

				// Log activity and emit events (mirror tasks.update so completion via
				// the quick-complete checkbox also triggers automations)
				const updatedTask = await ctx.db.get(args.id);
				if (updatedTask) {
					await ActivityHelpers.taskCompleted(ctx, updatedTask as TaskDocument);
					await markTaskStopsVisited(
						ctx,
						updatedTask.orgId,
						updatedTask as TaskDocument,
					);

					await emitStatusChangeEvent(
						ctx,
						updatedTask.orgId,
						"task",
						updatedTask._id,
						oldStatus,
						"completed",
						"tasks.complete",
					);

					await emitRecordUpdatedEvent(
						ctx,
						updatedTask.orgId,
						"task",
						updatedTask._id,
						["status", "completedAt"],
						"tasks.complete",
					);
				}

				return args.id;
			},
		);
	},
});

/**
 * Delete a task
 */
export const remove = userMutation({
	args: { id: v.id("tasks") },
	handler: async (ctx, args): Promise<TaskId> => {
		await ctx.requireLevel("tasks", "delete");

		const task = await ctx.orgEntity("tasks", args.id); // Validate access
		await ctx.requireRecordScope(
			"tasks",
			() => task.assigneeUserId === ctx.user._id,
		);

		await ctx.db.delete(args.id);
		return args.id;
	},
});

/**
 * Get task statistics for dashboard
 */
export const getStats = optionalUserQuery({
	args: { today: v.optional(v.number()) },
	handler: async (ctx, args): Promise<TaskStats> => {
		const orgId = ctx.orgId;
		if (!orgId) return createEmptyTaskStats();
		await ctx.requireLevel("tasks", "view");

		let tasks = await ctx.db
			.query("tasks")
			.withIndex("by_org", (q) => q.eq("orgId", orgId))
			.collect();

		tasks = await ctx.scopedToActor(
			"tasks",
			tasks,
			(task) => task.assigneeUserId,
		);
		const actionableTasks = tasks.filter(
			(task) => task.status === "pending" || task.status === "in-progress",
		);
		const activeTasks = await filterActiveScheduledItems(ctx, actionableTasks);
		const activeTaskIds = new Set(activeTasks.map((task) => task._id));

		const stats: TaskStats = {
			total: tasks.length,
			byStatus: {
				pending: 0,
				inProgress: 0,
				completed: 0,
				cancelled: 0,
			},
			todayTasks: 0,
			overdue: 0,
			thisWeek: 0,
			recurring: 0,
		};

		const today = args.today ?? DateUtils.startOfDay(Date.now());
		const tomorrow = DateUtils.addDays(today, 1);
		const nextWeek = DateUtils.addDays(today, 7);

		tasks.forEach((task: TaskDocument) => {
			// Count by status
			if (task.status === "pending") {
				stats.byStatus.pending++;
			} else if (task.status === "in-progress") {
				stats.byStatus.inProgress++;
			} else if (task.status === "completed") {
				stats.byStatus.completed++;
			} else if (task.status === "cancelled") {
				stats.byStatus.cancelled++;
			}

			// Count today's tasks (actionable only)
			if (
				activeTaskIds.has(task._id) &&
				task.date >= today &&
				task.date < tomorrow &&
				(task.status === "pending" || task.status === "in-progress")
			) {
				stats.todayTasks++;
			}

			// Count this week's tasks
			if (
				activeTaskIds.has(task._id) &&
				task.date >= today &&
				task.date < nextWeek &&
				(task.status === "pending" || task.status === "in-progress")
			) {
				stats.thisWeek++;
			}

			// Count overdue tasks
			if (
				activeTaskIds.has(task._id) &&
				task.date < today &&
				(task.status === "pending" || task.status === "in-progress")
			) {
				stats.overdue++;
			}

			// Count recurring tasks
			if (task.repeat && task.repeat !== "none") {
				stats.recurring++;
			}
		});

		return stats;
	},
});

/**
 * Sidebar badge: actionable tasks due today or overdue. Web-only; getStats
 * stays for mobile but needs the whole table for its totals.
 */
export const getSidebarCounts = optionalUserQuery({
	args: { today: v.number() },
	handler: async (
		ctx,
		args,
	): Promise<{ todayTasks: number; overdue: number }> => {
		const orgId = ctx.orgId;
		if (!orgId) return { todayTasks: 0, overdue: 0 };
		await ctx.requireLevel("tasks", "view");

		const tomorrow = DateUtils.addDays(args.today, 1);
		const actionable = ["pending", "in-progress"] as const;
		const range = (
			status: (typeof actionable)[number],
			from: number | null,
			to: number,
		) =>
			ctx.db
				.query("tasks")
				.withIndex("by_org_status_date", (q) => {
					const byStatus = q.eq("orgId", orgId).eq("status", status);
					return from === null
						? byStatus.lt("date", to)
						: byStatus.gte("date", from).lt("date", to);
				})
				.collect();

		const [overdueRows, todayRows] = await Promise.all([
			Promise.all(actionable.map((s) => range(s, null, args.today))),
			Promise.all(actionable.map((s) => range(s, args.today, tomorrow))),
		]);
		const [scopedOverdue, scopedTodayTasks] = await Promise.all([
			ctx.scopedToActor("tasks", overdueRows.flat(), (t) => t.assigneeUserId),
			ctx.scopedToActor("tasks", todayRows.flat(), (t) => t.assigneeUserId),
		]);
		const [overdue, todayTasks] = await Promise.all([
			filterActiveScheduledItems(ctx, scopedOverdue),
			filterActiveScheduledItems(ctx, scopedTodayTasks),
		]);
		return { todayTasks: todayTasks.length, overdue: overdue.length };
	},
});

/**
 * Get today's tasks
 */
// TODO: Candidate for deletion if confirmed unused.
export const getToday = optionalUserQuery({
	args: {
		assigneeUserId: v.optional(v.id("users")),
		today: v.optional(v.number()),
	},
	handler: async (ctx, args): Promise<TaskDocument[]> => {
		const orgId = ctx.orgId;
		if (!orgId) return emptyListResult();
		await ctx.requireLevel("tasks", "view");

		const today = args.today ?? DateUtils.startOfDay(Date.now());
		const tomorrow = DateUtils.addDays(today, 1);

		let tasks = await ctx.db
			.query("tasks")
			.withIndex("by_date", (q) =>
				q.eq("orgId", orgId).gte("date", today).lt("date", tomorrow),
			)
			.collect();

		// Filter by assignee if specified
		if (args.assigneeUserId) {
			await validateUserAccess(ctx, args.assigneeUserId, orgId);
			tasks = tasks.filter(
				(task) => task.assigneeUserId === args.assigneeUserId,
			);
		}

		tasks = await ctx.scopedToActor(
			"tasks",
			tasks,
			(task) => task.assigneeUserId,
		);
		tasks = await filterActiveScheduledItems(ctx, tasks);

		return tasks.sort((a, b) => {
			// Sort by start time if available, otherwise by creation time
			if (a.startTime && b.startTime) {
				return a.startTime.localeCompare(b.startTime);
			}
			return a._creationTime - b._creationTime;
		});
	},
});

/**
 * Get overdue tasks
 */
export const getOverdue = optionalUserQuery({
	args: {
		assigneeUserId: v.optional(v.id("users")),
		today: v.optional(v.number()),
	},
	handler: async (ctx, args): Promise<TaskDocument[]> => {
		const orgId = ctx.orgId;
		if (!orgId) return emptyListResult();
		await ctx.requireLevel("tasks", "view");

		const today = args.today ?? DateUtils.startOfDay(Date.now());

		const [pending, inProgress] = await Promise.all([
			ctx.db
				.query("tasks")
				.withIndex("by_org_status_date", (q) =>
					q.eq("orgId", orgId).eq("status", "pending").lt("date", today),
				)
				.collect(),
			ctx.db
				.query("tasks")
				.withIndex("by_org_status_date", (q) =>
					q.eq("orgId", orgId).eq("status", "in-progress").lt("date", today),
				)
				.collect(),
		]);

		let tasks = [...pending, ...inProgress];

		// Filter by assignee if specified
		if (args.assigneeUserId) {
			await validateUserAccess(ctx, args.assigneeUserId, orgId);
			tasks = tasks.filter(
				(task) => task.assigneeUserId === args.assigneeUserId,
			);
		}

		tasks = await ctx.scopedToActor(
			"tasks",
			tasks,
			(task) => task.assigneeUserId,
		);
		tasks = await filterActiveScheduledItems(ctx, tasks);

		// Most recent overdue first, creation order within a date — mobile pins it.
		return tasks.sort(
			(a, b) => b.date - a.date || a._creationTime - b._creationTime,
		);
	},
});

/**
 * Get upcoming tasks (due within the next 7 days) for dashboard/home page
 */
export const getUpcoming = optionalUserQuery({
	args: {
		assigneeUserId: v.optional(v.id("users")),
		daysAhead: v.optional(v.number()), // Default to 7 days if not specified
		today: v.optional(v.number()),
	},
	handler: async (ctx, args): Promise<TaskDocument[]> => {
		const orgId = ctx.orgId;
		if (!orgId) return emptyListResult();
		await ctx.requireLevel("tasks", "view");

		const today = args.today ?? DateUtils.startOfDay(Date.now());
		const daysAhead = args.daysAhead || 7;
		const futureDate = DateUtils.addDays(today, daysAhead);

		let tasks = await ctx.db
			.query("tasks")
			.withIndex("by_date", (q) =>
				q.eq("orgId", orgId).gte("date", today).lt("date", futureDate),
			)
			.collect();

		// Only include pending and in-progress tasks
		tasks = tasks.filter(
			(task) => task.status === "pending" || task.status === "in-progress",
		);

		// Filter by assignee if specified
		if (args.assigneeUserId) {
			await validateUserAccess(ctx, args.assigneeUserId, orgId);
			tasks = tasks.filter(
				(task) => task.assigneeUserId === args.assigneeUserId,
			);
		}

		tasks = await ctx.scopedToActor(
			"tasks",
			tasks,
			(task) => task.assigneeUserId,
		);
		tasks = await filterActiveScheduledItems(ctx, tasks);

		// Sort by date, then by start time
		return tasks.sort((a, b) => {
			// First sort by date
			if (a.date !== b.date) {
				return a.date - b.date;
			}

			// Then by start time if available
			if (a.startTime && b.startTime) {
				return a.startTime.localeCompare(b.startTime);
			}

			return a._creationTime - b._creationTime;
		});
	},
});

/**
 * Get tasks assigned to a specific user
 */
// TODO: Candidate for deletion if confirmed unused.
export const getByUser = optionalUserQuery({
	args: {
		userId: v.id("users"),
		status: v.optional(
			v.union(
				v.literal("pending"),
				v.literal("in-progress"),
				v.literal("completed"),
				v.literal("cancelled"),
			),
		),
		includeCompleted: v.optional(v.boolean()), // Whether to include completed tasks
	},
	handler: async (ctx, args): Promise<TaskDocument[]> => {
		const orgId = ctx.orgId;
		if (!orgId) return emptyListResult();
		await ctx.requireLevel("tasks", "view");

		// Validate the user exists and belongs to the same org
		await validateUserAccess(ctx, args.userId, orgId);

		let tasks = await ctx.db
			.query("tasks")
			.withIndex("by_org_assignee", (q) =>
				q.eq("orgId", orgId).eq("assigneeUserId", args.userId),
			)
			.collect();

		// Scoped members may only read their own assignments this way
		tasks = await ctx.scopedToActor(
			"tasks",
			tasks,
			(task) => task.assigneeUserId,
		);

		// Filter by status if specified
		if (args.status) {
			tasks = tasks.filter((task) => task.status === args.status);
		} else if (!args.includeCompleted) {
			// By default, exclude completed and cancelled tasks
			tasks = tasks.filter(
				(task) => task.status === "pending" || task.status === "in-progress",
			);
		}

		// Sort by date, then by start time
		return tasks.sort((a, b) => {
			// First sort by date
			if (a.date !== b.date) {
				return a.date - b.date;
			}

			// Then by start time if available
			if (a.startTime && b.startTime) {
				return a.startTime.localeCompare(b.startTime);
			}

			return a._creationTime - b._creationTime;
		});
	},
});
