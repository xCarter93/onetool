"use node";
import { NonRetryableError } from "@convex-dev/workpool";
import {
	DocumentApi,
	DocumentSigner,
	EmbeddedDocumentEditJsonRequest,
	EmbeddedDocumentRequest,
	RevokeDocument,
	SendForSign,
} from "boldsign";
import { v } from "convex/values";
import { api, internal } from "./_generated/api";
import { action, internalAction } from "./_generated/server";

// ============================================================================
// BoldSign API Configuration
// ============================================================================

const LOG_PREFIX = "[BoldSign]";

/**
 * Get the BoldSign API key from environment, throwing if not configured.
 */
function getBoldSignApiKey(): string {
	const apiKey = process.env.BOLDSIGN_API_KEY;
	if (!apiKey) {
		throw new Error(
			"BOLDSIGN_API_KEY is not configured. Please add it to your environment variables.",
		);
	}
	return apiKey;
}

/**
 * Initialize and configure the BoldSign DocumentApi client.
 */
function createDocumentApi(): InstanceType<typeof DocumentApi> {
	const apiKey = getBoldSignApiKey();
	const documentApi = new DocumentApi();
	documentApi.setApiKey(apiKey);
	return documentApi;
}

/**
 * Post-send redirect fallback (postMessage is the primary signal). The redirect
 * fires in the sender's own session, so normalize via URL() and require http(s)
 * rather than reflecting a raw caller-supplied string.
 */
function buildRedirectUrl(
	origin: string | undefined,
	quoteId: string,
): string | undefined {
	if (!origin) return undefined;
	try {
		const parsed = new URL(origin);
		if (parsed.protocol === "https:" || parsed.protocol === "http:") {
			return `${parsed.origin}/quotes/${quoteId}`;
		}
	} catch {
		// Ignore a malformed caller-provided origin.
	}
	return undefined;
}

// ============================================================================
// Actions
// ============================================================================

/**
 * Result of creating an embedded BoldSign send request.
 * Annotated explicitly to avoid the _generated/api type cycle.
 */
type CreateEmbeddedResult =
	// `reused` = an existing draft (e.g. Save & Close) was resumed rather than
	// minted; the client must not discard it on back-navigation.
	| { ok: true; sendUrl: string; boldsignDocumentId: string; reused: boolean }
	| { ok: false; reason: "limit"; used: number; limit: number }
	| { ok: false; reason: "no_signer" }
	| { ok: false; reason: "no_pdf" };

/**
 * Create an embedded BoldSign sending request for a quote's latest PDF and
 * return a sendUrl to render in an iframe. The user places/confirms fields and
 * edits recipients inside BoldSign's editor, then clicks Send themselves.
 *
 * Replaces the old one-shot `sendDocumentForSignature`. The quote is not marked
 * "sent" here — that transition happens on the Sent webhook once the user
 * actually sends. Enforces the free-plan monthly e-sig cap server-side.
 */
export const createEmbeddedSignatureRequest = action({
	args: {
		quoteId: v.id("quotes"),
		// The caller's window origin, used only to build the in-iframe
		// post-send redirect fallback (postMessage is the primary signal).
		origin: v.optional(v.string()),
	},
	handler: async (ctx, args): Promise<CreateEmbeddedResult> => {
		// Org-scoped context: latest PDF, derived signers, cap verdict, reusable Draft.
		const context = await ctx.runQuery(
			internal.boldsign.getEmbeddedRequestContext,
			{ quoteId: args.quoteId },
		);

		// Nothing to send until a quote PDF exists.
		if (!context.ok) {
			return { ok: false, reason: "no_pdf" };
		}

		if (context.recurringAgreement)
			throw new Error(
				"Use Send agreement for signature to preserve the approved terms",
			);

		// Enforce the monthly cap before creating any BoldSign draft.
		if (context.usage.overCap) {
			return {
				ok: false,
				reason: "limit",
				used: context.usage.used,
				limit: context.usage.limit ?? 0,
			};
		}

		// Resume an existing embedded Draft. A fresh edit URL is minted per visit
		// rather than replaying the stored sendUrl, so the draft stays reachable
		// after that link lapses instead of being replaced by a new document.
		if (context.existing) {
			const editRequest = new EmbeddedDocumentEditJsonRequest();
			editRequest.showToolbar = true;
			editRequest.showSendButton = true;
			editRequest.showPreviewButton = true;
			editRequest.showNavigationButtons = true;
			editRequest.sendViewOption =
				EmbeddedDocumentEditJsonRequest.SendViewOptionEnum.FillingPage;
			// This link is per-visit; a day is ample for one editing session and
			// well inside BoldSign's 30-day ceiling.
			editRequest.linkValidTill = new Date(Date.now() + 24 * 60 * 60 * 1000);
			editRequest.redirectUrl = buildRedirectUrl(args.origin, args.quoteId);

			const editApi = createDocumentApi();
			const edited = await editApi.createEmbeddedEditUrl(
				context.existing.boldsignDocumentId,
				editRequest,
			);
			if (!edited.editUrl) {
				throw new Error("BoldSign did not return an embedded edit URL");
			}
			return {
				ok: true,
				sendUrl: edited.editUrl,
				boldsignDocumentId: context.existing.boldsignDocumentId,
				reused: true,
			};
		}

		// Need at least one signer with an email to send.
		if (context.signers.length === 0) {
			return { ok: false, reason: "no_signer" };
		}

		// Download the stored quote PDF into a Node buffer.
		const blob = await ctx.storage.get(context.pdfStorageId);
		// Document row can outlive its blob; same outcome as having no PDF at
		// all — no BoldSign draft is created.
		if (!blob) {
			return { ok: false, reason: "no_pdf" };
		}
		const pdfBuffer = Buffer.from(await blob.arrayBuffer());

		// Build the embedded request. Invisible text tags in the PDF pre-place
		// the signature/date fields; land on FillingPage (edit recipients) with
		// navigation to PreparePage (adjust fields) before sending.
		const request = new EmbeddedDocumentRequest();
		request.title = context.quoteTitle;
		request.message = context.message;
		request.files = [
			{
				value: pdfBuffer,
				options: {
					filename: context.filename,
					contentType: "application/pdf",
				},
			},
		];
		request.signers = context.signers.map((s) => {
			const signer = new DocumentSigner();
			signer.name = s.name;
			signer.emailAddress = s.email;
			signer.signerOrder = s.signerOrder;
			signer.signerType = DocumentSigner.SignerTypeEnum.Signer;
			return signer;
		});
		request.useTextTags = true;
		request.enableSigningOrder = context.enableSigningOrder;
		request.sendViewOption =
			EmbeddedDocumentRequest.SendViewOptionEnum.FillingPage;
		request.showNavigationButtons = true;
		request.showSendButton = true;
		request.showToolbar = true;
		request.showSaveButton = true;
		request.disableEmails = false;

		const sendUrlExpiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000; // 7 days
		request.sendLinkValidTill = new Date(sendUrlExpiresAt);
		request.redirectUrl = buildRedirectUrl(args.origin, args.quoteId);

		const documentApi = createDocumentApi();
		console.log(
			`${LOG_PREFIX} Creating embedded request with ${context.signers.length} signer(s)`,
		);
		const response =
			await documentApi.createEmbeddedRequestUrlDocument(request);

		if (!response.sendUrl || !response.documentId) {
			throw new Error("BoldSign did not return an embedded send URL");
		}

		// Persist the Draft (boldsignDocumentId is required for webhook correlation).
		await ctx.runMutation(internal.boldsign.updateDocumentWithEmbeddedRequest, {
			quoteId: args.quoteId,
			documentId: context.documentId,
			boldsignDocumentId: response.documentId,
			sendUrl: response.sendUrl,
			sendUrlExpiresAt,
			sentTo: context.signers.map((s) => ({
				name: s.name,
				email: s.email,
				signerType: "Signer",
				signerOrder: s.signerOrder,
			})),
		});

		return {
			ok: true,
			sendUrl: response.sendUrl,
			boldsignDocumentId: response.documentId,
			reused: false,
		};
	},
});

/**
 * Discard an abandoned embedded Draft: the user opened the BoldSign editor but
 * navigated back without sending. Deletes the draft on BoldSign first and only
 * clears our local state when that succeeds (a 404 counts — already gone), so
 * a document the user actually sent moments earlier is never orphaned locally:
 * the delete call fails for in-progress documents and the Sent webhook wins.
 * Deleting a draft fires no BoldSign webhooks and no signer emails exist yet.
 */
export const discardEmbeddedSignatureRequest = action({
	args: { quoteId: v.id("quotes") },
	handler: async (ctx, args): Promise<{ discarded: boolean }> => {
		const draft = await ctx.runQuery(internal.boldsign.getEmbeddedDraft, {
			quoteId: args.quoteId,
		});
		if (!draft) return { discarded: false };

		const documentApi = createDocumentApi();
		try {
			await documentApi.deleteDocument(draft.boldsignDocumentId, true);
		} catch (error) {
			const status = (error as { response?: { status?: number } }).response
				?.status;
			if (status !== 404) {
				console.warn(`${LOG_PREFIX} Draft delete failed; keeping local state`, {
					boldsignDocumentId: draft.boldsignDocumentId,
					status,
					error: error instanceof Error ? error.message : String(error),
				});
				return { discarded: false };
			}
		}

		await ctx.runMutation(internal.boldsign.clearEmbeddedDraft, {
			documentId: draft.documentId,
			boldsignDocumentId: draft.boldsignDocumentId,
		});
		console.log(`${LOG_PREFIX} Abandoned draft discarded`, {
			boldsignDocumentId: draft.boldsignDocumentId,
		});
		return { discarded: true };
	},
});

/**
 * Download a completed/signed document from BoldSign.
 *
 * Internal-only: it spends the shared platform API key and writes into storage,
 * so it must never be client-callable. Enqueued on `externalIoPool` from the
 * verified Completed webhook, which retries it; keep it idempotent.
 */
export const downloadCompletedDocument = internalAction({
	args: {
		documentId: v.id("documents"),
		boldsignDocumentId: v.string(),
	},
	handler: async (ctx, args) => {
		// Validate API key is configured
		const apiKey = getBoldSignApiKey();

		console.log(`${LOG_PREFIX} Downloading completed document`, {
			boldsignDocumentId: args.boldsignDocumentId,
		});

		try {
			// Build via URL/searchParams so the id can never inject extra query
			// parameters into a request carrying the platform credential.
			const url = new URL("https://api.boldsign.com/v1/document/download");
			url.searchParams.set("documentId", args.boldsignDocumentId);
			const downloadUrl = url.toString();

			// Set up fetch timeout using AbortController
			const controller = new AbortController();
			const timeoutId = setTimeout(() => controller.abort(), 10000); // 10 second timeout

			let response;
			try {
				response = await fetch(downloadUrl, {
					method: "GET",
					headers: {
						accept: "application/pdf, application/octet-stream",
						"X-API-KEY": apiKey,
					},
					signal: controller.signal,
				});
			} catch (error) {
				clearTimeout(timeoutId);
				if ((error as Error).name === "AbortError") {
					throw new Error(
						"Request to download document from BoldSign timed out after 10 seconds",
					);
				}
				throw error;
			}

			// Clear timeout on success
			clearTimeout(timeoutId);

			if (!response.ok) {
				throw new Error(
					`Failed to download document from BoldSign: ${response.status} ${response.statusText}`,
				);
			}

			// Get the PDF buffer
			const pdfBuffer = await response.arrayBuffer();

			// Store the signed PDF in Convex storage
			const blob = new Blob([pdfBuffer], { type: "application/pdf" });
			const signedStorageId = await ctx.storage.store(blob);

			console.log(`${LOG_PREFIX} Signed document stored`, {
				signedStorageId,
			});

			// Update the document record with the signed storage ID. If the
			// identity check rejects the delivery, reclaim the stored blob so a
			// stale/mismatched webhook can't leak orphaned storage.
			try {
				await ctx.runMutation(internal.boldsign.updateDocumentWithSignedPdf, {
					documentId: args.documentId,
					boldsignDocumentId: args.boldsignDocumentId,
					signedStorageId,
				});
			} catch (err) {
				await ctx.storage.delete(signedStorageId).catch(() => {
					/* swallow cleanup error so the original is the one re-thrown */
				});
				// Every way this mutation fails (row gone, BoldSign ID mismatch) is
				// permanent, so retrying just re-downloads the PDF to reject it again.
				throw new NonRetryableError(
					err instanceof Error ? err.message : String(err),
					{ cause: err },
				);
			}

			return { success: true, signedStorageId };
		} catch (error) {
			console.error(`${LOG_PREFIX} Error downloading completed document`, {
				boldsignDocumentId: args.boldsignDocumentId,
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	},
});

export const sendRecurringAgreementForSignature = action({
	args: { quoteId: v.id("quotes") },
	returns: v.union(
		v.object({ ok: v.literal(true) }),
		v.object({ ok: v.literal(false), reason: v.literal("no_pdf") }),
		v.object({ ok: v.literal(false), reason: v.literal("no_signer") }),
		v.object({
			ok: v.literal(false),
			reason: v.literal("limit"),
			used: v.number(),
			limit: v.number(),
		}),
	),
	handler: async (
		ctx,
		args,
	): Promise<
		| { ok: true }
		| { ok: false; reason: "no_pdf" | "no_signer" }
		| { ok: false; reason: "limit"; used: number; limit: number }
	> => {
		const apiClient = createDocumentApi();
		await ctx.runAction(api.pdfActions.ensureQuotePdf, {
			quoteId: args.quoteId,
		});
		const context = await ctx.runQuery(
			internal.boldsign.getEmbeddedRequestContext,
			args,
		);
		if (!context.ok) return context;
		if (!context.recurringAgreement)
			throw new Error("This quote is not a recurring agreement");
		if (context.usage.overCap)
			return {
				ok: false,
				reason: "limit",
				used: context.usage.used,
				limit: context.usage.limit ?? 0,
			};
		if (!context.signers.length) return { ok: false, reason: "no_signer" };
		const blob = await ctx.storage.get(context.pdfStorageId);
		if (!blob) return { ok: false, reason: "no_pdf" };
		const request = new SendForSign();
		request.title = context.quoteTitle;
		request.message = context.message;
		request.files = [
			{
				value: Buffer.from(await blob.arrayBuffer()),
				options: { filename: context.filename, contentType: "application/pdf" },
			},
		];
		request.signers = context.signers.map((s) => {
			const signer = new DocumentSigner();
			signer.name = s.name;
			signer.emailAddress = s.email;
			signer.signerOrder = s.signerOrder;
			signer.signerType = DocumentSigner.SignerTypeEnum.Signer;
			return signer;
		});
		request.useTextTags = true;
		request.enableSigningOrder = context.enableSigningOrder;
		request.disableEmails = false;
		await ctx.runMutation(internal.boldsign.reserveRecurringSignatureSend, {
			quoteId: args.quoteId,
			documentId: context.documentId,
		});
		try {
			const result = await apiClient.sendDocument(request);
			if (!result.documentId)
				throw new Error("The signature provider did not return a request ID");
			await ctx.runMutation(
				internal.boldsign.updateDocumentWithEmbeddedRequest,
				{
					quoteId: args.quoteId,
					documentId: context.documentId,
					boldsignDocumentId: result.documentId,
					sendUrl: "",
					sendUrlExpiresAt: Date.now(),
					recurringAgreementLocked: true,
					sentTo: context.signers.map((s) => ({ ...s, signerType: "Signer" })),
				},
			);
			await ctx.runMutation(internal.boldsign.handleWebhook, {
				boldsignDocumentId: result.documentId,
				eventType: "Sent",
				eventTimestamp: Date.now(),
			});
			return { ok: true };
		} catch {
			await ctx.runMutation(internal.boldsign.markRecurringSignatureUncertain, {
				documentId: context.documentId,
			});
			throw new Error(
				"The signature send could not be confirmed. Check the signature request before retrying to avoid sending twice.",
			);
		}
	},
});

export const withdrawRecurringAgreement = action({
	args: {
		seriesId: v.id("projectSeries"),
		expectedRevisionId: v.id("projectSeriesAgreementRevisions"),
	},
	returns: v.object({ withdrawn: v.boolean() }),
	handler: async (ctx, args): Promise<{ withdrawn: boolean }> => {
		const pending = await ctx.runQuery(
			api.projectSeriesAgreements.getWithdrawalContext,
			args,
		);
		if (
			pending.providerRevocationRequired &&
			pending.boldsignDocumentId &&
			!pending.providerAlreadyTerminal
		) {
			const documentApi = createDocumentApi();
			const properties = await documentApi.getProperties(
				pending.boldsignDocumentId,
			);
			const providerStatus = String(properties.status ?? "");
			if (providerStatus === "Completed")
				throw new Error(
					"This agreement was completed before its withdrawal could be confirmed",
				);
			if (["Revoked", "Declined", "Expired"].includes(providerStatus)) {
				const terminalEvent = providerStatus as
					| "Revoked"
					| "Declined"
					| "Expired";
				await ctx.runMutation(internal.boldsign.handleWebhook, {
					boldsignDocumentId: pending.boldsignDocumentId,
					eventType: terminalEvent,
					eventTimestamp: Date.now(),
				});
			} else {
				const request = new RevokeDocument();
				request.message =
					"This recurring agreement revision was withdrawn by the sender.";
				await documentApi.revokeDocument(pending.boldsignDocumentId, request);
				await ctx.runMutation(internal.boldsign.handleWebhook, {
					boldsignDocumentId: pending.boldsignDocumentId,
					eventType: "Revoked",
					eventTimestamp: Date.now(),
				});
			}
		}
		await ctx.runMutation(api.projectSeriesAgreements.completeWithdrawal, {
			...args,
			expectedDocumentId: pending.documentId,
			expectedBoldsignDocumentId: pending.boldsignDocumentId,
		});
		return { withdrawn: true };
	},
});
