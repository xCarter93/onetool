import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction } from "./_generated/server";
import { FALLBACK_REPLY_TO_EMAIL } from "./email/branding";
import { deriveVisibleText, stripTagBlocks } from "./email/replyParser";
import {
	bumpThread,
	resolveInboundThread,
	stripPlusTag,
} from "./email/threads";
import { EXTERNAL_FETCH_RETRY, externalIoPool } from "./externalIoPool";
import { getResendClient } from "./lib/resendClient";
import { internalMutation } from "./lib/triggers";

// Validate RESEND_API_KEY before initializing client
if (!process.env.RESEND_API_KEY) {
	throw new Error(
		"RESEND_API_KEY environment variable is not set. " +
			"Please configure it in your Convex dashboard under Settings > Environment Variables.",
	);
}

/** Cap on vendor error text copied onto an attachment row. */
const ATTACHMENT_ERROR_CAP = 1000;

/**
 * Handle inbound email from Resend webhook (Action)
 *
 * According to Resend docs, the webhook payload contains only metadata.
 * We need to call the Resend API to get the full email content.
 * See: https://resend.com/docs/dashboard/receiving/introduction
 *
 * This is an ACTION because it needs to fetch data from external API.
 */
export const handleInboundEmail = internalAction({
	args: {
		emailId: v.string(), // Resend email ID
		from: v.string(), // Sender email
		to: v.array(v.string()), // Recipient emails
		subject: v.string(),
		messageId: v.string(), // RFC 5322 Message-ID (webhook fallback)
		inReplyTo: v.optional(v.string()),
		references: v.optional(v.array(v.string())),
		attachments: v.optional(
			v.array(
				v.object({
					id: v.string(),
					filename: v.string(),
					content_type: v.string(),
					content_disposition: v.optional(v.string()),
					content_id: v.optional(v.string()),
				}),
			),
		),
	},
	handler: async (
		ctx,
		args,
	): Promise<{
		success: boolean;
		emailMessageId?: string;
		orgId?: string;
		error?: string;
	}> => {
		// Step 1: Fetch + normalize inbound content. receiving.get() reliably
		// returns RFC threading headers + received_for (verified live); prefer
		// those over the flaky webhook metadata.
		const content = await fetchInboundContent(args.emailId);

		if (!content) {
			console.error("Failed to fetch email content from Resend API");
			return { success: false, error: "Failed to fetch email content" };
		}

		// Prefer real RFC Message-IDs (API headers, then webhook metadata) so
		// future In-Reply-To/References lookups can match; the Resend emailId is
		// a last-resort placeholder only (same lossy-by-design tradeoff as the
		// thread backfill).
		const rfcMessageId = content.rfcMessageId ?? args.messageId ?? args.emailId;
		const inReplyTo = content.inReplyTo ?? args.inReplyTo;
		const references = capReferences(
			content.references.length > 0
				? content.references
				: (args.references ?? []),
		);
		const receivedForAddress = content.receivedForAddress ?? args.to[0];
		const visibleText = deriveVisibleText({
			text: content.text,
			html: content.html,
		});

		// Step 2: Persist via the mutation
		const result: {
			success: boolean;
			emailMessageId?: string;
			orgId?: string;
			error?: string;
		} = await ctx.runMutation(internal.resendReceiving.processInboundEmail, {
			emailId: args.emailId,
			from: args.from,
			to: args.to,
			subject: args.subject,
			rfcMessageId,
			inReplyTo,
			references,
			receivedForAddress,
			attachments: args.attachments,
			htmlBody: content.html,
			textBody: content.text,
			visibleText,
		});

		// Attachments are enqueued inside processInboundEmail, in the same
		// transaction as the message row. A duplicate delivery returns without
		// an emailMessageId and enqueues nothing.
		return result;
	},
});

/**
 * Process and store inbound email (Mutation)
 *
 * This is a MUTATION because it writes to the database.
 * It receives the email content from the action.
 */
export const processInboundEmail = internalMutation({
	args: {
		emailId: v.string(),
		from: v.string(),
		to: v.array(v.string()),
		subject: v.string(),
		rfcMessageId: v.string(),
		inReplyTo: v.optional(v.string()),
		references: v.optional(v.array(v.string())),
		receivedForAddress: v.optional(v.string()),
		attachments: v.optional(
			v.array(
				v.object({
					id: v.string(),
					filename: v.string(),
					content_type: v.string(),
					content_disposition: v.optional(v.string()),
					content_id: v.optional(v.string()),
				}),
			),
		),
		htmlBody: v.optional(v.string()),
		textBody: v.optional(v.string()),
		visibleText: v.optional(v.string()),
	},
	handler: async (ctx, args) => {
		if (!Array.isArray(args.to) || args.to.length === 0) {
			console.error("Invalid or empty 'to' array in incoming email", {
				to: args.to,
				from: args.from,
				subject: args.subject,
			});
			throw new Error("Email must have at least one recipient in 'to' field");
		}

		// Dedup: Resend/Svix can redeliver the same event (retries, dashboard
		// redelivery). One inbound email must produce exactly one row — a second
		// insert would also double-bump the thread's message/unread counts.
		const alreadyIngested = await ctx.db
			.query("emailMessages")
			.withIndex("by_resend_id", (q) => q.eq("resendEmailId", args.emailId))
			.first();
		if (alreadyIngested) {
			return {
				success: true,
				skipped: true,
				reason: "Duplicate delivery - already ingested",
			};
		}

		// Resolve recipient + any plus-addressed thread token, then the base
		// address that identifies the org.
		const recipientRaw = args.receivedForAddress ?? args.to[0];
		const { base: rawBaseAddress, token: plusToken } =
			stripPlusTag(recipientRaw);
		// Receiving addresses are stored lowercase; inbound recipients can arrive mixed-case.
		const baseAddress = rawBaseAddress.toLowerCase();

		// A plus-token deterministically identifies a thread (and thus its org)
		// for mail we originated — resolve it BEFORE any generic-inbox
		// short-circuit, so replies to orgs sending from the shared fallback
		// address (no receivingAddress configured) still route.
		let organization: Doc<"organizations"> | null = null;
		if (plusToken) {
			const tokenThreadId = ctx.db.normalizeId("emailThreads", plusToken);
			if (tokenThreadId) {
				const tokenThread = await ctx.db.get(tokenThreadId);
				if (tokenThread) {
					organization = await ctx.db.get(tokenThread.orgId);
				}
			}
		}

		if (!organization) {
			// Shared fallback bases are only meaningful with a resolvable plus-token:
			// support@ is the legacy replyTo base (now PostHog's inbox), replies@ is
			// the current one. Untokened (or dead-token) mail to either has no org.
			if (
				baseAddress === "support@onetool.biz" ||
				baseAddress === FALLBACK_REPLY_TO_EMAIL
			) {
				// Don't log sender/subject: inbound mail is third-party PII.
				console.log(
					`Skipping inbound email to shared address ${baseAddress}. Resend email id: ${args.emailId}`,
				);
				return {
					success: true,
					skipped: true,
					reason: "Shared fallback address - not organization-specific",
				};
			}

			// Find the org by receiving address via the index (not a table scan).
			organization = await ctx.db
				.query("organizations")
				.withIndex("by_receiving_address", (q) =>
					q.eq("receivingAddress", baseAddress),
				)
				.first();
		}

		if (!organization) {
			console.error(
				`Organization not found for receiving address: ${baseAddress}`,
			);
			return { success: false, error: "Organization not found" };
		}

		// Parse sender; match to a client contact if we know them (else unknown).
		const { email: fromEmail, name: fromName } = parseEmailAddress(args.from);
		// Contacts are stored via normalizeContactEmail (lowercase); senders aren't.
		const contactEmail = fromEmail.trim().toLowerCase();
		const clientContact = await ctx.db
			.query("clientContacts")
			.withIndex("by_org_email", (q) =>
				q.eq("orgId", organization._id).eq("email", contactEmail),
			)
			.first();
		let clientId: Id<"clients"> | null = clientContact?.clientId ?? null;

		const receivedAt = Date.now();

		// Resolve the thread (plus-token -> headers -> subject -> new). Unknown
		// senders still get a thread (clientId null) instead of being dropped.
		const threadDocId = await resolveInboundThread(ctx, {
			orgId: organization._id,
			clientId,
			plusToken,
			inReplyTo: args.inReplyTo ?? null,
			references: args.references ?? [],
			subject: args.subject,
			rfcMessageId: args.rfcMessageId,
			fromEmail,
			receivedAt,
		});

		// Adopt the thread's linked client when the sender isn't a recognized
		// contact (e.g. the thread was manually linked from the inbox), so new
		// messages on a linked thread don't regress to unlinked.
		const threadDoc = await ctx.db.get(threadDocId);
		if (!clientId && threadDoc?.clientId) {
			clientId = threadDoc.clientId;
		}

		const visibleText = args.visibleText ?? "";
		const messagePreview = (
			visibleText ||
			args.textBody ||
			(args.htmlBody ? stripHtml(args.htmlBody) : "")
		).substring(0, 100);

		const emailMessageId = await ctx.db.insert("emailMessages", {
			orgId: organization._id,
			clientId,
			resendEmailId: args.emailId,
			direction: "inbound",
			threadId: threadDocId, // legacy string mirror (kept through migration)
			threadDocId,
			rfcMessageId: args.rfcMessageId,
			inReplyTo: args.inReplyTo,
			references: args.references,
			subject: args.subject,
			messageBody: args.textBody || "",
			messagePreview,
			htmlBody: args.htmlBody,
			textBody: args.textBody,
			visibleText,
			fromEmail,
			fromName,
			toEmail: baseAddress,
			toName: organization.name,
			hasAttachments: !!(args.attachments && args.attachments.length > 0),
			status: "delivered",
			sentAt: receivedAt,
			deliveredAt: receivedAt,
		});

		// Thread aggregates (inbound => unread++); link a client if we just learned
		// one for a previously-unlinked thread.
		await bumpThread(ctx, threadDocId, {
			sentAt: receivedAt,
			participantEmail: fromEmail,
			incUnread: true,
			subject: args.subject,
			preview: messagePreview,
			direction: "inbound",
		});
		if (clientId && threadDoc && threadDoc.clientId === null) {
			await ctx.db.patch(threadDocId, { clientId });
		}

		// Activity row: client-scoped when known (via contact match or thread
		// link), else an unknown-sender note.
		if (clientId) {
			const entityName = clientContact
				? clientContact.firstName + " " + clientContact.lastName
				: ((await ctx.db.get(clientId))?.companyName ?? fromEmail);
			await ctx.db.insert("activities", {
				orgId: organization._id,
				userId: organization.ownerUserId,
				activityType: "email_delivered",
				entityType: "client",
				entityId: clientId,
				entityName,
				description: `Received email: ${args.subject}`,
				metadata: {
					emailId: emailMessageId,
					subject: args.subject,
					preview: messagePreview,
				},
				timestamp: receivedAt,
				isVisible: true,
			});
		} else {
			await ctx.db.insert("activities", {
				orgId: organization._id,
				userId: organization.ownerUserId,
				activityType: "email_delivered",
				entityType: "organization",
				entityId: organization._id,
				entityName: organization.name,
				description: `Received email from unknown sender: ${fromEmail}`,
				metadata: {
					emailId: emailMessageId,
					subject: args.subject,
					preview: messagePreview,
				},
				timestamp: receivedAt,
				isVisible: true,
			});
		}

		// Attachment rows land here, pending, and their downloads run on the
		// pool. Same transaction as the message, so a row and its job either
		// both exist or neither does. The message itself is never held back:
		// a flaky vendor fetch shouldn't delay mail that already arrived.
		for (const attachment of args.attachments ?? []) {
			const attachmentRowId = await ctx.db.insert("emailAttachments", {
				orgId: organization._id,
				emailMessageId,
				direction: "inbound",
				attachmentId: attachment.id,
				filename: attachment.filename,
				contentType: attachment.content_type,
				size: 0, // real size lands with the bytes
				downloadState: "pending",
				receivedAt,
			});

			await externalIoPool.enqueueAction(
				ctx,
				internal.resendReceiving.downloadAttachmentAction,
				{
					emailId: args.emailId,
					attachmentRowId,
					attachmentId: attachment.id,
					contentType: attachment.content_type,
				},
				{
					retry: EXTERNAL_FETCH_RETRY,
					onComplete: internal.resendReceiving.onAttachmentDownloadComplete,
					context: { attachmentRowId },
				},
			);
		}

		return {
			success: true,
			emailMessageId,
			orgId: organization._id,
		};
	},
});

/**
 * Fetch one attachment's bytes and attach them to its pending row.
 *
 * Enqueued on `externalIoPool`, which retries it, so every failure throws
 * rather than returning a status nobody reads. Idempotent: re-running against
 * an already-stored row is a no-op.
 */
export const downloadAttachmentAction = internalAction({
	args: {
		emailId: v.string(),
		attachmentRowId: v.id("emailAttachments"),
		attachmentId: v.string(),
		contentType: v.string(),
	},
	handler: async (ctx, args) => {
		const bytes = await fetchAttachment(args.emailId, args.attachmentId);

		const storageId = await ctx.storage.store(
			new Blob([bytes], { type: args.contentType }),
		);

		let adopted = false;
		try {
			adopted = await ctx.runMutation(
				internal.resendReceiving.attachStoredFile,
				{
					attachmentRowId: args.attachmentRowId,
					storageId,
					size: bytes.byteLength,
				},
			);
		} catch (err) {
			// Reclaim the blob we just wrote; the row it belonged to is gone, so
			// nothing will ever reference it.
			await ctx.storage.delete(storageId).catch(() => {});
			throw err;
		}
		// Same reclaim for the quiet case: a retry raced the original and the row
		// already points at someone else's blob.
		if (!adopted) await ctx.storage.delete(storageId).catch(() => {});
	},
});

/**
 * Attach a downloaded file to its pending row.
 *
 * Internal rather than `systemMutation`: the row already carries the org that
 * the inbound webhook resolved, and re-deriving it here would just be a second
 * chance to get it wrong.
 *
 * Returns whether the row adopted this blob; `false` means the caller owns an
 * orphan and has to reclaim it.
 */
export const attachStoredFile = internalMutation({
	args: {
		attachmentRowId: v.id("emailAttachments"),
		storageId: v.id("_storage"),
		size: v.number(),
	},
	returns: v.boolean(),
	handler: async (ctx, args) => {
		const row = await ctx.db.get(args.attachmentRowId);
		if (!row) {
			throw new Error(
				`Attachment row ${args.attachmentRowId} no longer exists`,
			);
		}
		if (row.storageId) return false; // already stored; a retry raced the original

		await ctx.db.patch(args.attachmentRowId, {
			storageId: args.storageId,
			size: args.size,
			downloadState: "stored",
			downloadError: undefined,
			downloadFailedAt: undefined,
		});
		return true;
	},
});

/**
 * Terminal outcome of a pooled attachment download. Marks the row failed so
 * the message can say the file didn't make it, rather than showing a chip that
 * spins forever.
 */
export const onAttachmentDownloadComplete = internalMutation({
	args: {
		workId: v.string(),
		context: v.object({ attachmentRowId: v.id("emailAttachments") }),
		result: v.any(),
	},
	handler: async (ctx, { context, result }) => {
		const row = await ctx.db.get(context.attachmentRowId);
		if (!row || row.storageId) return;
		if (result?.kind === "success") return;

		await ctx.db.patch(context.attachmentRowId, {
			downloadState: "failed",
			downloadFailedAt: Date.now(),
			downloadError:
				result?.kind === "failed"
					? String(result.error).slice(0, ATTACHMENT_ERROR_CAP)
					: "Download was cancelled",
		});
	},
});

// Helper functions

/**
 * Parse email address into name and email
 * Format: "John Doe <john@example.com>" or "john@example.com"
 */
function parseEmailAddress(address: string): { name: string; email: string } {
	// Bound first: `from` is an attacker-controlled webhook header that capBody
	// does not cover, and the old lazy `<(.+?)>$` was quadratic on a run of "<".
	// RFC 5322 caps a header far below this. Then split on the last angle bracket
	// pair with index scans instead of a backtracking regex.
	const bounded = address.slice(0, 998).trim();
	const open = bounded.lastIndexOf("<");
	if (open !== -1 && bounded.endsWith(">")) {
		return {
			name: bounded
				.slice(0, open)
				.trim()
				.replace(/^["']|["']$/g, ""),
			email: bounded.slice(open + 1, bounded.length - 1).trim(),
		};
	}
	return {
		name: bounded.split("@")[0],
		email: bounded,
	};
}

/**
 * Strip HTML tags to get plain text
 */
function stripHtml(html: string): string {
	// This runs inside a mutation transaction. `stripTagBlocks` scans by index
	// because the regex form is quadratic on a run of unclosed <style> opens
	// (3.1 s at the inbound cap); `[^<>]`, not `[^>]`, for the same reason.
	return stripTagBlocks(stripTagBlocks(html, "style"), "script")
		.replace(/<[^<>]*>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Fetch + normalize inbound content from the Resend Receiving API.
 * receiving.get() returns parsed html/text plus a headers object and top-level
 * message_id/received_for (verified live). We surface the RFC threading fields
 * here so the mutation matches provider-agnostically.
 */
interface NormalizedInboundContent {
	html?: string;
	text?: string;
	rfcMessageId: string | null;
	inReplyTo: string | null;
	references: string[];
	receivedForAddress: string | null;
}

/**
 * Inbound bodies are attacker-controlled and arrive before any recipient or org
 * resolution, so bound them at the boundary. Budgets are in UTF-8 *bytes*,
 * which is how Convex sizes a document: one emailMessages row stores the text
 * three times over (messageBody, textBody, visibleText) plus the html once, so
 * 3x64 KB + 256 KB leaves ample headroom under the 1 MiB limit for the subject
 * and the (also attacker-supplied) references list. Both are far above any
 * real email body.
 */
const MAX_TEXT_BODY_BYTES = 64_000;
const MAX_HTML_BODY_BYTES = 256_000;
/** RFC 5322 allows long References chains; 100 message-ids is already absurd. */
const MAX_REFERENCES = 100;
/** RFC 5322 caps a line at 998 octets; a longer token is never a real message-id. */
const MAX_REFERENCE_LENGTH = 998;

/** Drop oversized (attacker-supplied) tokens, then cap the count. */
const capReferences = (values: string[]): string[] =>
	values
		.filter((value) => value.length <= MAX_REFERENCE_LENGTH)
		.slice(0, MAX_REFERENCES);

const utf8Length = (value: string): number =>
	new TextEncoder().encode(value).length;

function capBody(
	value: string | undefined,
	maxBytes: number,
): string | undefined {
	if (!value) return undefined;
	if (utf8Length(value) <= maxBytes) return value;

	// Code units are >= 1 byte each, so maxBytes is a safe starting length;
	// shrink proportionally until it fits (converges in a couple of passes).
	let end = Math.min(value.length, maxBytes);
	let out = value.slice(0, end);
	while (end > 0 && utf8Length(out) > maxBytes) {
		// Floor at 0, not 1: a cap smaller than one character's UTF-8 width would
		// otherwise pin `end` at 1 and spin forever.
		end = Math.max(0, Math.floor((end * maxBytes) / utf8Length(out)) - 1);
		out = value.slice(0, end);
	}
	// Never leave a dangling high surrogate, which would encode as U+FFFD.
	const lastCode = out.charCodeAt(out.length - 1);
	if (lastCode >= 0xd800 && lastCode <= 0xdbff) out = out.slice(0, -1);

	console.warn(
		`Inbound body truncated from ${value.length} chars to ${out.length} (${maxBytes}-byte cap)`,
	);
	return out;
}

async function fetchInboundContent(
	emailId: string,
): Promise<NormalizedInboundContent | null> {
	try {
		const { data, error } =
			await getResendClient().emails.receiving.get(emailId);

		if (error) {
			console.error(`Resend API error:`, error);
			return null;
		}
		if (!data) {
			console.error("No data returned from Resend API");
			return null;
		}

		const d = data as unknown as {
			html?: string;
			text?: string;
			message_id?: string;
			received_for?: string[];
			headers?: Record<string, string>;
		};
		const headers = d.headers ?? {};
		const references = (headers["references"] ?? "")
			.split(/\s+/)
			.map((s) => s.trim())
			.filter(Boolean);

		return {
			html: capBody(d.html || undefined, MAX_HTML_BODY_BYTES),
			text: capBody(d.text || undefined, MAX_TEXT_BODY_BYTES),
			rfcMessageId: d.message_id || headers["message-id"] || null,
			inReplyTo: headers["in-reply-to"] ?? null,
			references: capReferences(references),
			receivedForAddress: d.received_for?.[0] ?? null,
		};
	} catch (error) {
		console.error("Error fetching email content:", error);
		return null;
	}
}

/**
 * Fetch one inbound attachment's bytes from Resend.
 *
 * Two steps, because the API never returns bytes: it returns a signed
 * `download_url` good for one hour. Both steps live in one call so a retry
 * always mints a fresh URL instead of reusing an expired one.
 *
 * Throws on every failure — the pool only retries what propagates.
 */
async function fetchAttachment(
	emailId: string,
	attachmentId: string,
): Promise<ArrayBuffer> {
	const { data, error } =
		await getResendClient().emails.receiving.attachments.get({
			emailId,
			id: attachmentId,
		});

	if (error) {
		throw new Error(
			`Resend attachment metadata failed for ${attachmentId}: ${error.message}`,
		);
	}
	if (!data?.download_url) {
		throw new Error(`Resend returned no download_url for ${attachmentId}`);
	}

	const response = await fetch(data.download_url);
	if (!response.ok) {
		throw new Error(
			`Attachment download failed for ${attachmentId}: ${response.status} ${response.statusText}`,
		);
	}

	return await response.arrayBuffer();
}
