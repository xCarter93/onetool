import { register as registerAgentComponent } from "@convex-dev/agent/test";
import { register as registerResendComponent } from "@convex-dev/resend/test";
import { register as registerWorkpoolComponent } from "@convex-dev/workpool/test";
import { register as registerPosthogComponent } from "@posthog/convex/test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import schema from "./schema";

/**
 * Test setup for Convex tests
 * This file exports a modules glob that convex-test uses to load all Convex functions
 */
// import.meta.glob is provided by Vitest (typed via vite/client)
export const modules = import.meta.glob("./**/*.ts");

// Schema for rate limiter component (from @convex-dev/rate-limiter)
const rateLimitSchema = defineSchema({
	rateLimits: defineTable({
		name: v.string(),
		key: v.optional(v.string()),
		shard: v.number(),
		value: v.number(),
		ts: v.number(),
	}).index("name", ["name", "key", "shard"]),
});

// Schema for aggregate components (from @convex-dev/aggregate)
const item = v.object({
	k: v.any(),
	v: v.any(),
	s: v.number(),
});

const aggregate = v.object({
	count: v.number(),
	sum: v.number(),
});

const aggregateSchema = defineSchema({
	btree: defineTable({
		root: v.id("btreeNode"),
		namespace: v.optional(v.any()),
		maxNodeSize: v.number(),
	}).index("by_namespace", ["namespace"]),
	btreeNode: defineTable({
		items: v.array(item),
		subtrees: v.array(v.id("btreeNode")),
		aggregate: v.optional(aggregate),
	}),
});

// Modules for aggregate components
// In pnpm monorepo, dependencies are hoisted to root node_modules
// Try multiple paths to find the aggregate component modules
// import.meta.glob is provided by Vitest (typed via vite/client)
const aggregateModulesRoot = import.meta.glob(
	"/node_modules/@convex-dev/aggregate/dist/esm/component/**/*.js",
) as Record<string, () => Promise<unknown>>;

// Fallback: try relative path from packages/backend
// import.meta.glob is provided by Vitest (typed via vite/client)
const aggregateModulesRelative = import.meta.glob(
	"../../node_modules/@convex-dev/aggregate/dist/esm/component/**/*.js",
) as Record<string, () => Promise<unknown>>;

// Use whichever path found the modules
const aggregateModules =
	Object.keys(aggregateModulesRoot).length > 0
		? aggregateModulesRoot
		: aggregateModulesRelative;

// Rate limiter component modules
// import.meta.glob is provided by Vitest (typed via vite/client)
const rateLimiterModulesRoot = import.meta.glob(
	"/node_modules/@convex-dev/rate-limiter/dist/component/**/*.js",
) as Record<string, () => Promise<unknown>>;

// Fallback: try relative path from packages/backend
// import.meta.glob is provided by Vitest (typed via vite/client)
const rateLimiterModulesRelative = import.meta.glob(
	"../../node_modules/@convex-dev/rate-limiter/dist/component/**/*.js",
) as Record<string, () => Promise<unknown>>;

const rateLimiterModules =
	Object.keys(rateLimiterModulesRoot).length > 0
		? rateLimiterModulesRoot
		: rateLimiterModulesRelative;

// Schema for migrations component (from @convex-dev/migrations)
const migrationsSchema = defineSchema({
	migrations: defineTable({
		name: v.string(),
		cursor: v.union(v.string(), v.null()),
		isDone: v.boolean(),
		workerId: v.optional(v.id("_scheduled_functions")),
		error: v.optional(v.string()),
		processed: v.number(),
		latestStart: v.number(),
		latestEnd: v.optional(v.number()),
	})
		.index("name", ["name"])
		.index("isDone", ["isDone"]),
});

// Migrations component modules
// import.meta.glob is provided by Vitest (typed via vite/client)
const migrationsModulesRoot = import.meta.glob(
	"/node_modules/@convex-dev/migrations/dist/esm/component/**/*.js",
) as Record<string, () => Promise<unknown>>;

// Fallback: try relative path from packages/backend
// import.meta.glob is provided by Vitest (typed via vite/client)
const migrationsModulesRelative = import.meta.glob(
	"../../node_modules/@convex-dev/migrations/dist/esm/component/**/*.js",
) as Record<string, () => Promise<unknown>>;

const migrationsModules =
	Object.keys(migrationsModulesRoot).length > 0
		? migrationsModulesRoot
		: migrationsModulesRelative;

/**
 * Creates a test instance with all components registered
 * Use this instead of calling convexTest directly to ensure components are available
 */
export function setupConvexTest() {
	const t = convexTest(schema, modules);

	// Register rate limiter component if available
	if (Object.keys(rateLimiterModules).length > 0) {
		t.registerComponent("rateLimiter", rateLimitSchema, rateLimiterModules);
	} else {
		console.warn(
			"Warning: Rate limiter modules not found. Tests requiring rate limiting may fail.",
		);
	}

	// Register aggregate components if available
	// Some tests may not need aggregates, so we register conditionally
	if (Object.keys(aggregateModules).length > 0) {
		t.registerComponent("clientCounts", aggregateSchema, aggregateModules);
		t.registerComponent("projectCounts", aggregateSchema, aggregateModules);
		t.registerComponent("quoteCounts", aggregateSchema, aggregateModules);
		t.registerComponent("invoiceRevenue", aggregateSchema, aggregateModules);
	} else {
		console.warn(
			"Warning: Aggregate modules not found. Tests requiring aggregates may fail.",
		);
	}

	// Register migrations component if available
	if (Object.keys(migrationsModules).length > 0) {
		t.registerComponent("migrations", migrationsSchema, migrationsModules);
	} else {
		console.warn(
			"Warning: Migrations modules not found. Tests requiring migrations may fail.",
		);
	}

	// AI assistant agent component (ships its own test registration helper)
	registerAgentComponent(t);

	// externalIoPool component (ships its own test registration helper, same
	// pattern as the agent component). Name must match convex.config.ts.
	registerWorkpoolComponent(t, "externalIoPool");

	// Durable email component (send_email automations / sendOutbound). Its
	// internal delivery loop doesn't run under convex-test — sends enqueue into
	// component tables and return an id, which is all the app contract needs.
	registerResendComponent(t);
	// The resend component mounts its own rate-limiter and workpool children;
	// without them its batch loop throws once per enqueued email.
	if (Object.keys(rateLimiterModules).length > 0) {
		t.registerComponent(
			"resend/rateLimiter",
			rateLimitSchema,
			rateLimiterModules,
		);
	}
	registerWorkpoolComponent(t, "resend/emailWorkpool");

	registerPosthogComponent(t);

	return t;
}
