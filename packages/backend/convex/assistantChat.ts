import {
	abortStream,
	listStreams,
	listUIMessages,
	saveMessage,
	syncStreams,
	vStreamArgs,
} from "@convex-dev/agent";
import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalQuery } from "./_generated/server";
import { assistantAgent, INSTRUCTIONS } from "./assistantAgent";
import {
	PROMPT_MAX_LENGTH,
	SCREEN_CONTEXT_MAX_LENGTH,
} from "./lib/assistantShared";
import { getCurrentUserOrgId, getCurrentUserOrThrow } from "./lib/auth";
import {
	consumeMeter,
	entitlementsFromIdentity,
	requireFeature,
	requireMeter,
} from "./lib/entitlements";
import { userMutation, userQuery } from "./lib/factories";
import { trackServerException } from "./lib/posthog";
import { localTodayUtcMidnight } from "./lib/schedule";
import { rateLimiter } from "./rateLimits";

/**
 * AI assistant chat plumbing.
 *
 * Flow: client calls `createThread` (once), then per message `sendMessage`
 * (mutation — optimistic-update friendly) followed by `streamResponse`
 * (action, called directly from the client so the user's Clerk identity
 * propagates into every tool's ctx.runQuery — org scoping depends on this;
 * scheduled functions would run unauthenticated).
 */

const TITLE_MAX_LENGTH = 60;

export const createThread = userMutation({
	args: {},
	handler: async (ctx) => {
		const { threadId } = await assistantAgent.createThread(ctx, {
			userId: ctx.user._id,
		});
		await ctx.db.insert("agentThreadMeta", {
			threadId,
			orgId: ctx.orgId,
			userId: ctx.user._id,
			lastMessageAt: Date.now(),
		});
		return { threadId };
	},
});

export const sendMessage = userMutation({
	args: { threadId: v.string(), prompt: v.string() },
	handler: async (ctx, args) => {
		await requireFeature(ctx, "aiAssistant");
		if (args.prompt.length > PROMPT_MAX_LENGTH) {
			throw new Error(
				`Message is too long (max ${PROMPT_MAX_LENGTH} characters)`,
			);
		}
		const meta = await ctx.db
			.query("agentThreadMeta")
			.withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
			.unique();
		if (!meta || meta.orgId !== ctx.orgId || meta.userId !== ctx.user._id) {
			throw new Error("Thread not found");
		}

		// Org-shared daily message meter, debited exactly once per user message.
		// streamResponse retries reuse the saved messageId and never re-debit.
		const { plan } = await entitlementsFromIdentity(ctx);
		// One timestamp for both calls so the check and the debit can't straddle
		// a UTC-midnight period boundary.
		const now = Date.now();
		await requireMeter(ctx, ctx.orgId, "assistantMessages", plan, { now });
		await consumeMeter(ctx, ctx.orgId, "assistantMessages", { now });

		const { messageId } = await saveMessage(ctx, components.agent, {
			threadId: args.threadId,
			userId: ctx.user._id,
			prompt: args.prompt,
		});

		await ctx.db.patch(meta._id, {
			lastMessageAt: Date.now(),
			// Pins the one message streamResponse may generate for — see authorizeThread.
			lastPromptMessageId: messageId,
			...(meta.title ? {} : { title: args.prompt.slice(0, TITLE_MAX_LENGTH) }),
		});

		return { messageId };
	},
});

/** Auth + plan check usable from the action: identity propagates via
 *  ctx.runQuery, and the entitlement gate needs a database-backed ctx. */
export const authorizeThread = internalQuery({
	args: { threadId: v.string(), promptMessageId: v.string() },
	handler: async (
		ctx,
		args,
	): Promise<{
		userId: Id<"users">;
		distinctId: string;
		timezone: string | undefined;
	}> => {
		await requireFeature(ctx, "aiAssistant");
		const user = await getCurrentUserOrThrow(ctx);
		const orgId = await getCurrentUserOrgId(ctx);
		const meta = await ctx.db
			.query("agentThreadMeta")
			.withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
			.unique();
		if (!meta || meta.orgId !== orgId || meta.userId !== user._id) {
			throw new Error("Thread not found");
		}
		// Only the message sendMessage last metered may be generated for; retrying
		// that same message is free, replaying an older one is not. Threads whose
		// meta predates the field are unpinned until their next sendMessage.
		if (
			meta.lastPromptMessageId !== undefined &&
			meta.lastPromptMessageId !== args.promptMessageId
		) {
			throw new Error(
				"That message can no longer be regenerated. Send it again.",
			);
		}
		const org = await ctx.db.get(orgId);
		return {
			userId: user._id,
			distinctId: user.externalId,
			timezone: org?.timezone,
		};
	},
});

function localWallClock(now: number, timeZone: string) {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone,
		weekday: "long",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(now);
	const get = (type: Intl.DateTimeFormatPartTypes) =>
		parts.find((p) => p.type === type)?.value;
	return `${get("weekday")}, ${get("year")}-${get("month")}-${get("day")}, ${get("hour")}:${get("minute")}`;
}

// Relative dates ("tomorrow") must resolve against the org's local day, not
// UTC — US evenings are already the next day in UTC.
export function currentDatePrompt(now: number, timezone: string | undefined) {
	let zone = timezone ?? "UTC";
	let local: string;
	try {
		local = localWallClock(now, zone);
	} catch {
		zone = "UTC";
		local = localWallClock(now, zone);
	}
	return `It is currently ${local} local time in the business's timezone (${zone}). Resolve "today", "tomorrow", and other relative dates from this local date. The current UTC instant is ${new Date(now).toISOString()} — use it only to compare against UTC event timestamps from tools, never to work out the calendar date.`;
}

// A user Stop (abortResponse) is not a failure — don't report or rethrow it.
function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}

export const streamResponse = action({
	args: {
		threadId: v.string(),
		promptMessageId: v.string(),
		// Client-serialized snapshot of what the user is looking at (route +
		// view parameters only, never data values — see useScreenContext).
		screenContext: v.optional(v.string()),
	},
	// Explicit return type: this module is in the generated api graph, so
	// inferring through ctx.runQuery(internal…) would create a type cycle.
	handler: async (ctx, args): Promise<void> => {
		// authorizeThread also enforces the plan gate and the metered-message
		// pin — this action can be invoked directly with any saved
		// promptMessageId, and each call costs a full LLM generation.
		const { userId, distinctId, timezone } = await ctx.runQuery(
			internal.assistantChat.authorizeThread,
			{ threadId: args.threadId, promptMessageId: args.promptMessageId },
		);

		// Rate-limit here, not in sendMessage: this action can be re-invoked
		// directly with an existing promptMessageId, each call costing a full
		// LLM generation.
		await rateLimiter.limit(ctx, "assistantMessage", {
			key: userId,
			throws: true,
		});

		// Per-call `system` overrides the agent's static instructions, letting us
		// anchor relative dates ("this week", "overdue") to the real current date.
		const now = Date.now();
		const datePrompt = currentDatePrompt(now, timezone);
		const toolCtx = {
			...ctx,
			orgToday: localTodayUtcMidnight(now, timezone),
		};
		// Oversized context is dropped, not truncated — cut JSON is worse than none.
		const screenBlock =
			args.screenContext &&
			args.screenContext.length <= SCREEN_CONTEXT_MAX_LENGTH
				? `\n\n<current-screen>\n${args.screenContext}\n</current-screen>`
				: "";
		// The AI SDK masks mid-stream provider errors as "An error occurred."
		// before they reach a catch block; onError is the only place the real
		// error is still visible, so capture it there and keep its message for
		// the rethrow below.
		let streamFailure: string | undefined;
		try {
			await assistantAgent.streamText(
				toolCtx,
				{ threadId: args.threadId, userId },
				{
					promptMessageId: args.promptMessageId,
					system: `${INSTRUCTIONS}\n\n${datePrompt}${screenBlock}`,
					// No reasoningEffort here: gpt-5.4 chat-completions rejects
					// reasoning_effort combined with function tools (400), and the
					// 5.4 models already default to effort "none" — the fast path.
					onError: async ({ error }) => {
						const cause =
							error instanceof Error && error.cause ? error.cause : error;
						if (isAbortError(cause)) return;
						streamFailure =
							cause instanceof Error ? cause.message : String(cause);
						await trackServerException(ctx, {
							error: cause,
							source: "assistantChat.streamResponse",
							distinctId,
							properties: { threadId: args.threadId },
						});
					},
				},
				{ saveStreamDeltas: true },
			);
		} catch (error) {
			if (isAbortError(error)) return;
			throw new ConvexError(
				`Assistant response failed: ${streamFailure ?? (error instanceof Error ? error.message : String(error))}`,
			);
		}
		// onError marks the stream failed without guaranteeing the awaited
		// consumption throws — surface the failure to the client either way.
		if (streamFailure !== undefined) {
			throw new ConvexError(`Assistant response failed: ${streamFailure}`);
		}
	},
});

/** Stop button: aborting the stream row makes streamResponse's next delta
 *  write fail, which cancels the model call. Returns 0 before the first delta
 *  has created a stream — the client retries until one exists. */
export const abortResponse = userMutation({
	args: { threadId: v.string() },
	handler: async (ctx, args) => {
		const meta = await ctx.db
			.query("agentThreadMeta")
			.withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
			.unique();
		if (!meta || meta.orgId !== ctx.orgId || meta.userId !== ctx.user._id) {
			throw new Error("Thread not found");
		}
		const streams = await listStreams(ctx, components.agent, {
			threadId: args.threadId,
			includeStatuses: ["streaming"],
		});
		let aborted = 0;
		for (const stream of streams) {
			if (
				await abortStream(ctx, components.agent, {
					streamId: stream.streamId,
					reason: "Stopped by user",
				})
			) {
				aborted++;
			}
		}
		return { aborted };
	},
});

export const listThreadMessages = userQuery({
	args: {
		threadId: v.string(),
		paginationOpts: paginationOptsValidator,
		streamArgs: vStreamArgs,
	},
	handler: async (ctx, args) => {
		const meta = await ctx.db
			.query("agentThreadMeta")
			.withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
			.unique();
		if (!meta || meta.orgId !== ctx.orgId || meta.userId !== ctx.user._id) {
			throw new Error("Thread not found");
		}

		const paginated = await listUIMessages(ctx, components.agent, {
			threadId: args.threadId,
			paginationOpts: args.paginationOpts,
		});
		const streams = await syncStreams(ctx, components.agent, {
			threadId: args.threadId,
			streamArgs: args.streamArgs,
		});
		return { ...paginated, streams };
	},
});

export const listThreads = userQuery({
	args: {},
	handler: async (ctx) => {
		const threads = await ctx.db
			.query("agentThreadMeta")
			.withIndex("by_org_user", (q) =>
				q.eq("orgId", ctx.orgId).eq("userId", ctx.user._id),
			)
			.order("desc")
			.take(50);
		return threads.map((t) => ({
			threadId: t.threadId,
			title: t.title ?? "New conversation",
			lastMessageAt: t.lastMessageAt,
		}));
	},
});
