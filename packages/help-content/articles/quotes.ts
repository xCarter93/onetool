import type { HelpArticle } from "../types";

export const quotesArticles: HelpArticle[] = [
	{
		slug: "creating-a-quote",
		title: "Creating a quote",
		subtitle: "Build a priced proposal with line items, a discount, and tax.",
		kind: "howto",
		availability: "all",
		permission: "Admins, and members with access to quotes.",
		keywords: [
			"estimate",
			"proposal",
			"line items",
			"discount",
			"tax",
			"pdf",
			"numbering",
		],
		sections: [
			{
				heading: "How quotes work",
				blocks: [
					{
						type: "paragraph",
						text: "A quote is a priced proposal for a job. You build it as a draft, add line items, and send it when it is ready. Your client approves or declines, and an approved quote converts straight into an invoice, so the price you agreed on is the price you bill.",
					},
					{
						type: "paragraph",
						text: "OneTool numbers quotes for you. Your first quote is Q-000001, and each new quote takes the next number automatically.",
					},
				],
			},
			{
				heading: "Create the quote",
				blocks: [
					{
						type: "steps",
						items: [
							"Go to **Quotes** in the sidebar and click **Create Quote**.",
							"Pick the **Client**. This is the only required field.",
							"Attach a **Project** if the quote belongs to a specific job.",
							"Give the quote a **Title**, and set a **Valid until** date if the price has a shelf life.",
							"Add a **Message to client** and any **Terms & conditions**.",
							"Click **Create quote**. OneTool creates the draft, opens the quote, and puts your cursor in the first line item so you can start typing right away.",
						],
					},
					{
						type: "media",
						media: "image",
						caption: "The New quote dialog",
						asset: "quotes/creating-a-quote/new-quote-dialog",
					},
					{
						type: "note",
						text: "The **Valid until** date is informational. Nothing changes automatically when it passes, and the quote keeps its status. A quote only shows as Expired when an e-signature request lapses before it is signed. You can change the date any time before your client approves or declines, even on a sent quote, and extending an expired quote makes it available to your client again.",
					},
				],
			},
			{
				heading: "Copy a quote to recurring projects",
				blocks: [
					{
						type: "steps",
						items: [
							"Open a quote attached to a project in an active recurring series and save the content you want to reuse.",
							"Choose **Use for this series** from the quote’s actions, then **Copy drafts only**. Review the counts, then choose **Copy drafts**.",
							"Open the project’s overview to manage **Future quote setup**. The saved version is used for later visits; source edits are published only when you copy again.",
						],
					},
					{
						type: "paragraph",
						text: "Each copy has its own quote number and line items. The saved title, message, terms, discount, tax and PDF display settings are reused, and totals are recalculated. Copies start as drafts and stay hidden from the client portal until sent. Copying does not carry over approval, signatures, documents, signing settings or the original offer’s expiry date.",
					},
					{
						type: "paragraph",
						text: "A recurring agreement is different from an ordinary copied quote. Its PDF records the service scope, cadence, billing method and reusable payment terms. Approved future visits identify the agreement they inherit and do not ask the client to sign each visit again. A visit-specific price change is shown as an override. Choose **Use agreement pricing** on that visit’s quote to return it to the approved agreement terms.",
					},
					{
						type: "paragraph",
						text: "To close an unapproved agreement, open its series and choose **Discard draft** or **Withdraw proposal**. The quote and agreement history remain. Quotes retained as agreement history cannot be deleted, even after a proposal is discarded. Use **Revise agreement** to replace approved terms or **End series** to stop future work while keeping the approval history.",
					},
					{
						type: "paragraph",
						text: "Choose **Use for this series** on a draft quote in an active series, then **Set up a recurring agreement**, the recommended option. It saves the proposed service scope, cadence, billing rhythm and payment schedule. Reopening setup restores those saved terms so you can continue the same proposal. Then click **Generate PDF** on the quote to create the approval version. The quote header shows the agreement steps **Set up**, **PDF**, **Sent** and **Approved**, and the series page shows the same state. The setup dialog shows the current series schedule; open **Change schedule** only if the agreement should change the cadence, and the series page then shows the change before the client sees it. If an agreement quote was marked approved by hand before this rule existed, the series page shows **Not activated**; withdraw the proposal, then send it to the client again. If an unsent agreement PDF already exists, OneTool asks before replacing it; if the client has already received a proposal, withdraw it from the series page first. While a series has an agreement, **Copy drafts only** is unavailable and future visits change through **Revise agreement** on the series page.",
					},
					{
						type: "paragraph",
						text: "Copying again replaces the same source’s eligible draft copies, including ordinary edits to those drafts. Manually created quotes and quotes copied from another source remain separate. Copies that have been sent or approved, moved, explicitly removed or invoiced are preserved. Started, skipped and past visits are also excluded.",
					},
					{
						type: "paragraph",
						text: "Choose **Stop copying** beside saved quote setup to prevent copies on newly created visits. Existing quotes and line items stay unchanged. Deleting the source quote alone does not stop its saved setup; the setup remains manageable from the project.",
					},
					{
						type: "paragraph",
						text: "Copying and stopping require organization-wide access to projects and quotes, plus permission to modify both. These controls are available on Free and Business. Stop saved quote copying before changing the series client or property, then save setup for the new scope.",
					},
				],
			},
			{
				heading: "Add line items",
				blocks: [
					{
						type: "paragraph",
						text: "Line items are the priced pieces of the job, and you edit them right on the quote in a spreadsheet-style grid. Click any cell and type. The subtotal, discount, tax, and total recalculate live as you go.",
					},
					{
						type: "steps",
						items: [
							"Fill in the first row: a **Description**, a **Qty**, a **Unit** (like hour), and a **Rate**. **Cost** is optional and internal.",
							"Press **Enter** to move down a row. On the last row, Enter adds a new one. The arrow keys move between cells.",
							"Add more rows any time with **New row** at the bottom of the grid.",
							"Click **SKU** on a row to fill its description, unit, rate, and cost from your saved price list.",
							"Drag the handle on the left of a row to reorder it, and tick the row checkboxes to duplicate or delete several rows at once.",
						],
					},
					{
						type: "media",
						media: "image",
						caption: "The line item grid on a quote",
						asset: "quotes/creating-a-quote/line-item-editor-with-a-discount",
					},
					{
						type: "tip",
						text: "Already have the numbers in a spreadsheet? Copy the rows and paste them into the grid. OneTool reads the columns in the same order the grid shows them (description, quantity, unit, rate, then cost) and creates a line for each row.",
					},
					{
						type: "paragraph",
						text: "There is no Save button. Every edit saves on its own, and the marker in the **Line Items** header reads **All changes saved** once it lands. If a value cannot be saved, OneTool says so and puts the cell back the way it was.",
					},
					{
						type: "note",
						text: "**Cost** and **Margin** are for you, not the client. They are never printed on the quote the client sees.",
					},
					{
						type: "tip",
						text: "Quotes convert straight into invoices later, so write line items the way you want them to appear on the bill.",
					},
					{
						type: "note",
						text: "Line items, pricing, the title, and the terms are editable while the quote is a **draft**. Once it is sent, the grid goes read only. Click **Revert to draft** in the quote header to make changes, which pulls the quote from your client's portal until you send it again.",
					},
				],
			},
			{
				heading: "Set the discount, tax, and what the client sees",
				blocks: [
					{
						type: "paragraph",
						text: "The footer below the grid holds the pricing controls. Set a **Discount** in the first field and pick **$** or **%** with the buttons inside it, then set a **Tax** rate as a percentage in the field below. The totals beside them update as you type, and both save a moment after you stop typing.",
					},
					{
						type: "paragraph",
						text: "The **Client view** button under those fields opens **What the client sees**, which controls the columns that print on the client's copy: quantities, unit prices, line totals, and the grand total. Its label shows how many are on, and you can turn off anything you would rather not show, like unit prices on a fixed-price job.",
					},
				],
			},
			{
				heading: "Preview and generate the PDF",
				blocks: [
					{
						type: "paragraph",
						text: "Click **Preview Document** in the **Line Items** header to see the client's copy exactly as it will be saved. The preview needs at least one line item. From the preview you can download a copy or click **Generate PDF** to store it on the quote.",
					},
					{
						type: "paragraph",
						text: "**Generate PDF** is also in the quote header, and it is available in every status, so you can produce a copy while drafting or after approval. The [e-signature flow](/help/quotes/e-signatures) builds its signature request from the quote's PDF.",
					},
					{
						type: "paragraph",
						text: "If the quote changes while its PDF is being generated, OneTool asks you to generate it again. PDFs used for a signature request or approval are kept with that history; make a new version for further changes.",
					},
					{
						type: "note",
						text: "The **Generated PDF** preview in the right-hand panel keeps track of the saved copy. Its colored header shows the status at a glance: green means the PDF matches the quote, amber means the quote's content changed since it was generated, whether line items, pricing, or terms, and offers a **Regenerate** button. Regenerate before you send so the client gets the current numbers.",
					},
				],
			},
		],
		faq: [
			{
				question: "Do I have to pick a project?",
				answer:
					"No. Only the client is required. Attach a project when the quote belongs to a specific job you are already tracking.",
			},
			{
				question: "What happens when the Valid until date passes?",
				answer:
					"Nothing automatic. The date is informational and the quote keeps its current status. Only a lapsed e-signature request marks a quote as Expired. You can extend the date any time before your client approves or declines, and extending an expired quote makes it available to your client again.",
			},
			{
				question: "Can I still edit line items after I send the quote?",
				answer:
					"Not directly. Editing is draft only, so click Revert to draft in the quote header first, which pulls the quote from your client's portal until you resend it. Approved and declined quotes stay locked for good, so the priced agreement keeps exactly what the client saw. To price a new version, create a new quote.",
			},
			{
				question: "Can I delete a quote?",
				answer:
					"Yes, unless an invoice has been created from it. Delete is available in the quote header in every status, but a converted quote cannot be deleted until you remove or unlink its invoice.",
			},
		],
		related: [
			"quotes/sending-quotes-and-approvals",
			"quotes/e-signatures",
			"getting-started/send-your-first-quote",
		],
	},
	{
		slug: "sending-quotes-and-approvals",
		title: "Sending quotes and approvals",
		subtitle:
			"Put a quote in front of your client and record the decision, from sent to invoiced.",
		kind: "howto",
		availability: "all",
		permission: "Admins, and members with access to quotes.",
		keywords: [
			"estimate",
			"client portal",
			"mark as sent",
			"declined",
			"expired",
			"convert to invoice",
			"custom email",
			"attachments",
			"cc",
			"bcc",
			"status",
		],
		sections: [
			{
				heading: "The quote lifecycle",
				blocks: [
					{
						type: "paragraph",
						text: "Every quote carries a status, and the buttons in the quote header change to match it.",
					},
					{
						type: "list",
						items: [
							"**Draft**: you are still building it. Only your team can see it, and the header shows **Mark as Sent**.",
							"**Sent**: live in your client's portal, awaiting a decision. The header shows **Mark Approved** and **Revert to draft**.",
							"**Approved**: your client said yes. The header shows **Convert to Invoice** and **Reopen**.",
							"**Declined**: your client passed. The header shows **Reopen**.",
							"**Expired**: an e-signature request lapsed before it was signed. The header shows **Reopen**.",
						],
					},
					{
						type: "paragraph",
						text: "**Send to Client**, **Generate PDF**, and **Delete** are available in every status, with these exceptions. **Send to Client** greys out once the **Valid until** date has passed, so extend the date first. On an approved quote the button still opens the send modal, but the two email choices are refused and only **Send for e-signature** is left; convert the quote to an invoice instead. And a quote cannot be deleted once an invoice has been created from it, until you remove or unlink that invoice.",
					},
				],
			},
			{
				heading: "Send the quote",
				blocks: [
					{
						type: "steps",
						items: [
							"Open the quote and give the line items and total a final look.",
							"Open the **⋯** menu in the quote header and click **Send to Client**.",
							"Pick how you want to send it.",
						],
					},
					{
						type: "list",
						items: [
							"**Portal template**: the branded email with a link to review and approve. You see a preview of the exact email before it goes out, and its wording is fixed.",
							"**Custom email**: write your own subject and message. OneTool adds no greeting, signature, or footer, and the portal link still goes with it.",
							"**Send for e-signature**: collect a signature on the quote PDF instead. See [E-signatures](/help/quotes/e-signatures).",
						],
					},
					{
						type: "paragraph",
						text: "Either email choice sends to your client's primary contact by default, moves the quote to **Sent**, and gives them a link straight to the quote in their portal, where they can approve or decline it. Sending again on a quote that is already sent reads **Resend to Client**.",
					},
					{
						type: "note",
						text: "Sending needs the client to have a primary contact with an email address; OneTool tells you if one is missing. **Mark as Sent** flips the status without emailing anyone, so save it for quotes you delivered outside OneTool. On the Free plan the modal says how many sends you have left this month. The first send of a quote uses one, and resending is free. You can also send from the quotes list: open a quote's quick-view drawer and use the same action there.",
					},
				],
			},
			{
				heading: "Recipients and attachments",
				blocks: [
					{
						type: "paragraph",
						text: "Both email choices share the same recipient lines and attachment tray, so you can add a second reader or send a photo with the quote.",
					},
					{
						type: "list",
						items: [
							"**Recipients.** **To** starts with the primary contact. Click **Add CC/BCC** to reveal the other two lines, which take any address you type. A custom email lets you type any address on the **To** line as well. Any typed address can receive the email, but only an email saved as a contact on this client can sign in to review or approve the quote. The portal template keeps **To** on the client's own contacts.",
							"**The quote PDF.** The most recent version you generated is attached already. Remove it with the X, or use the clock icon to pick a different version, including a signed PDF where one exists.",
							"**Your own files.** **Attach file** adds photos, documents, and anything else the job needs. All attachments together can total 20MB, and program files are refused.",
						],
					},
					{
						type: "note",
						text: "If you edited the quote after generating its PDF, the attachment reads **Content changed since generation**. The refresh button beside it rebuilds the PDF from the current numbers. Sending the older version is still allowed, so this is a warning rather than a block.",
					},
					{
						type: "paragraph",
						text: "Every quote you send this way lands in the client's conversation in your [inbox](/help/inbox/unified-inbox), and their reply comes back to the same place. If an address has hard-bounced or marked one of your emails as spam, the send is refused and OneTool names the address.",
					},
				],
			},
			{
				heading: "Change a quote you have already sent",
				blocks: [
					{
						type: "paragraph",
						text: "A sent quote is locked, so the numbers never change under your client while they are deciding. To fix a price, a line item, the title, or the terms, click **Revert to draft** in the quote header and confirm. The quote leaves your client's portal and their link stops working, and everything is editable again. Click **Send to Client** when it is ready to go back; that emails the revised quote and makes their link work again. If the **Valid until** date has passed while you were editing, extend it first: sending is blocked past that date in every status, drafts included. (**Mark as Sent** only flips the status, so save it for quotes you delivered outside OneTool.)",
					},
					{
						type: "note",
						text: "**Valid until** is the exception: you can extend it on a sent quote without reverting anything, right up until your client approves or declines. Extending an expired quote makes it available to your client again, and nothing is emailed, so nudge them yourself.",
					},
				],
			},
			{
				heading: "What your client does",
				blocks: [
					{
						type: "paragraph",
						text: "Your client signs in to their portal with a one-time code sent to their email. On a sent quote they review the pricing, sign by typing or drawing, and click **Approve quote**. If it is not right, **Decline this quote** lets them pick a reason and add a note.",
					},
					{
						type: "media",
						media: "image",
						caption: "The approval panel in the client portal",
						asset:
							"quotes/sending-quotes-and-approvals/approval-panel-in-the-client-portal",
					},
					{
						type: "paragraph",
						text: "Each portal approval is recorded with the signature and an audit trail, which you can review on the quote's **Approval Audit** tab. For the full client-side walkthrough, see [What your clients see](/help/client-portal/what-your-clients-see) and [Approving quotes and paying invoices](/help/client-portal/approving-quotes-and-paying-invoices).",
					},
				],
			},
			{
				heading: "Record the decision yourself",
				blocks: [
					{
						type: "paragraph",
						text: "Clients do not always click buttons. If yours approves over the phone or on paper, record it so the quote can move on.",
					},
					{
						type: "steps",
						items: ["Open the sent quote.", "Click **Mark Approved**."],
					},
					{
						type: "paragraph",
						text: "If a declined or expired quote comes back around, click **Reopen** to pick it back up and send it again.",
					},
					{
						type: "note",
						text: "Recurring agreement quotes cannot be marked approved by hand. Their approval has to come from the client, through the portal, an in-person signature on the mobile app, or an e-signature request, because that approval covers every future visit. Use **Send to Client** as with any quote: the portal template or a custom email lets the client approve in the portal, and **Send for e-signature** sends the locked agreement PDF for signature. Mark Approved is not offered on agreement quotes.",
					},
				],
			},
			{
				heading: "Convert to an invoice",
				blocks: [
					{
						type: "paragraph",
						text: "Once a quote is approved, billing is one click. **Convert to Invoice** creates an invoice with the same line items and totals, ready to review and send. See [Creating an invoice](/help/invoices-and-payments/creating-an-invoice).",
					},
					{
						type: "note",
						text: "Each quote converts once. If an invoice already exists for the quote, a second conversion is blocked, so the same approval is never billed twice.",
					},
					{
						type: "note",
						text: "A percentage discount on the quote is recorded as a fixed dollar amount on the invoice. The total stays the same.",
					},
				],
			},
		],
		faq: [
			{
				question: "Can my client see a draft quote?",
				answer:
					"No. Draft quotes are not visible in the portal. Your client sees the quote once you mark it as sent.",
			},
			{
				question: "What happens after a decline?",
				answer:
					"The quote moves to Declined. If the conversation continues, click Reopen to pick the quote back up and send an updated version.",
			},
			{
				question: "Can my client pay from the quote?",
				answer:
					"No. Payment happens on invoices. Convert the approved quote to an invoice and send it, and your client can pay it in their portal.",
			},
		],
		related: [
			"quotes/e-signatures",
			"client-portal/approving-quotes-and-paying-invoices",
			"invoices-and-payments/creating-an-invoice",
			"inbox/unified-inbox",
		],
	},
	{
		slug: "e-signatures",
		title: "E-signatures",
		subtitle:
			"Collect a formal, emailed signature that approves the quote for you.",
		kind: "howto",
		availability: "all",
		permission: "Admins, and members with access to quotes.",
		keywords: [
			"signature request",
			"esign",
			"sign",
			"countersignature",
			"signing order",
			"digital signature",
		],
		sections: [
			{
				heading: "Two paths to an approved quote",
				blocks: [
					{
						type: "paragraph",
						text: "For many jobs, a portal approval is all you need: your client signs in, signs on screen, and the quote is approved. When you want a formal, emailed signature request instead, send the quote for e-signature. OneTool builds the request from the quote's PDF, your client signs from their email, and completion approves the quote automatically.",
					},
					{
						type: "paragraph",
						text: "The two paths are independent. Sending an e-signature request does not turn off portal approval, and either one ends with an approved quote.",
					},
				],
			},
			{
				heading: "Send a signature request",
				blocks: [
					{
						type: "steps",
						items: [
							"Open the **⋯** menu in the quote header and click **Send to Client**.",
							"Choose **Send for e-signature**.",
							"Wait a moment while OneTool builds the request from the quote's latest PDF and opens the embedded signing editor.",
							"Place the signature fields and review the recipients in the editor.",
							"Send the request from inside the editor. Your client receives the signature request by email.",
						],
					},
					{
						type: "media",
						media: "image",
						caption: "The embedded signing editor",
						asset: "quotes/e-signatures/embedded-signing-editor",
					},
					{
						type: "note",
						text: "Sending needs a current PDF. Click **Generate PDF** after changing the quote or before starting another signature request. A PDF already used for a sent or completed request stays with that request; generate a new version for the next one.",
					},
					{
						type: "note",
						text: "Sending needs a client contact with an email address on file. If there is none, the page shows **Add a client contact first** instead of the editor.",
					},
					{
						type: "note",
						text: "If you back out before sending, a **Leave without sending?** prompt lets you choose **Keep draft**, **Discard draft**, or **Stay in editor**.",
					},
				],
			},
			{
				heading: "Add a countersigner",
				blocks: [
					{
						type: "paragraph",
						text: "Some quotes need a signature from your side too. You can require a countersignature from a team member and control who signs first.",
					},
					{
						type: "steps",
						items: [
							"Open the quote's **Signatures** tab.",
							"Turn on **Requires organization countersignature**.",
							"Pick the team member who will countersign.",
							"Drag the signers to set the order, your client first or your team member first.",
						],
					},
				],
			},
			{
				heading: "Track requests on the Signatures tab",
				blocks: [
					{
						type: "paragraph",
						text: "The **Signatures** tab shows every signature request for the quote and where it stands: Draft, Sent, Viewed, Signed, Completed, Declined, Revoked, or Expired.",
					},
					{
						type: "list",
						items: [
							"When the current request reaches Completed, all required signatures are finished and the quote is approved automatically. A single signer finishing does not approve a request that still needs a countersignature.",
							"A request you saved but never sent shows **Resume editing** and **Discard**. Discarding removes only the unsent request; the quote and its PDF stay put.",
							"If the current request lapses before everyone signs, it shows Expired and the pending quote becomes Expired too. Click **Reopen** on the quote to pick it back up.",
						],
					},
					{
						type: "media",
						media: "image",
						caption: "The Signatures tab with a completed request",
						asset:
							"quotes/e-signatures/signatures-tab-with-a-completed-request",
					},
					{
						type: "paragraph",
						text: "If you reopen or revise a quote, a response to an older signature request does not approve the newer offer. Completed older requests keep their signed documents and history. Repeated or delayed responses do not reverse an existing approval or repeat its approval notification.",
					},
					{
						type: "note",
						text: "The signed PDF is fetched and filed on its own once a request completes, so it turns up with the quote's other documents without you doing anything. On the rare occasion it can't be retrieved, admins get a notification naming the quote. The signature itself is still valid and on file with the signing provider, so nobody has to sign again.",
					},
				],
			},
			{
				heading: "Monthly send limits",
				blocks: [
					{
						type: "paragraph",
						text: "The Free plan includes 5 e-signature sends per month, and the count resets at the start of each month. The Business plan has no limit.",
					},
					{
						type: "paragraph",
						text: "If you hit the cap mid-flow, the page tells you how many sends you have used this month and shows a **View plans** link so you can upgrade.",
					},
					{
						type: "tip",
						text: "Only requests you actually send count against the limit. You can prepare a draft early and send it when the client is ready.",
					},
				],
			},
		],
		faq: [
			{
				question:
					"Can my client still approve in the portal after I send a signature request?",
				answer:
					"Yes. Portal approval and the e-signature request stay independent. Whichever your client completes first approves the quote.",
			},
			{
				question: "What happens when everyone has signed?",
				answer:
					"The request shows Completed and the quote is approved automatically. From there you can convert it to an invoice.",
			},
			{
				question: "What if the request expires before my client signs?",
				answer:
					"The request shows Expired and the quote's status becomes Expired. Reopen the quote and send a new request. On the Free plan the new send counts toward your monthly limit.",
			},
		],
		related: [
			"quotes/sending-quotes-and-approvals",
			"client-portal/approving-quotes-and-paying-invoices",
			"settings-and-team/plans-and-billing",
		],
	},
];
