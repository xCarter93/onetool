"use client";

import { api } from "@onetool/backend/convex/_generated/api";
import type { Id } from "@onetool/backend/convex/_generated/dataModel";
import { useMutation } from "convex/react";
import {
	Download,
	FileIcon,
	FolderOpen,
	Image as ImageIcon,
	Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import Modal from "@/components/ui/modal";
import { useConfirmDialog } from "@/hooks/use-confirm-dialog";
import { useToast } from "@/hooks/use-toast";
import { convexErrorMessage } from "@/lib/convex-error";
import type { UnifiedProjectDocument } from "./project-documents-section";

function formatFileSize(bytes: number): string {
	if (bytes === 0) return "0 Bytes";
	const k = 1024;
	const sizes = ["Bytes", "KB", "MB", "GB"];
	const i = Math.min(
		Math.floor(Math.log(bytes) / Math.log(k)),
		sizes.length - 1,
	);
	return Math.round((bytes / Math.pow(k, i)) * 100) / 100 + " " + sizes[i];
}

function formatDate(timestamp: number): string {
	const userLocale =
		typeof navigator !== "undefined" ? navigator.language : undefined;
	return new Date(timestamp).toLocaleDateString(userLocale, {
		year: "numeric",
		month: "short",
		day: "numeric",
	});
}

const isImage = (mimeType: string) => mimeType.startsWith("image/");
const isPdf = (mimeType: string) => mimeType === "application/pdf";

const SOURCE_BADGE: Record<
	UnifiedProjectDocument["source"],
	{ label: string; className: string }
> = {
	uploaded: {
		label: "Uploaded",
		className:
			"bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-400 border-blue-200 dark:border-blue-800",
	},
	communication: {
		label: "From Chat",
		className:
			"bg-purple-50 dark:bg-purple-900/20 text-purple-700 dark:text-purple-400 border-purple-200 dark:border-purple-800",
	},
	"signed-quote": {
		label: "Signed Quote",
		className:
			"bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-400 border-green-200 dark:border-green-800",
	},
};

interface ProjectDocumentsModalProps {
	isOpen: boolean;
	onClose: () => void;
	documents: UnifiedProjectDocument[];
	projectId: Id<"projects">;
}

export function ProjectDocumentsModal({
	isOpen,
	onClose,
	documents,
}: ProjectDocumentsModalProps) {
	const toast = useToast();
	const { confirm } = useConfirmDialog();
	const removeDocument = useMutation(api.projectDocuments.remove);

	const handleDelete = async (doc: UnifiedProjectDocument) => {
		const confirmed = await confirm({
			title: "Delete Document",
			message: "This will permanently delete this document.",
			confirmLabel: "Delete",
			variant: "destructive",
			itemName: doc.fileName,
		});

		if (!confirmed) return;

		try {
			await removeDocument({ id: doc._id as Id<"projectDocuments"> });
			toast.success("Deleted", `${doc.fileName} has been removed.`);
		} catch (err) {
			toast.error("Delete failed", convexErrorMessage(err, "Failed to delete"));
		}
	};

	return (
		<Modal
			isOpen={isOpen}
			onClose={onClose}
			title="Project Documents"
			size="lg"
		>
			{documents.length === 0 ? (
				<div className="flex flex-col items-center justify-center py-12 text-center">
					<div className="w-16 h-16 bg-muted rounded-lg flex items-center justify-center mb-4">
						<FolderOpen className="h-8 w-8 text-muted-foreground" />
					</div>
					<h3 className="text-sm font-semibold text-foreground mb-2">
						No documents yet
					</h3>
					<p className="text-sm text-muted-foreground max-w-sm">
						Upload documents from the sidebar or attach files in team
						communications.
					</p>
				</div>
			) : (
				<div className="grid grid-cols-1 gap-3">
					{documents.map((doc) => (
						<div
							key={doc._id}
							className="flex items-center gap-3 p-3 bg-muted/50 rounded-lg border border-border"
						>
							{/* File icon */}
							<div className="shrink-0">
								{isImage(doc.mimeType) ? (
									<div className="h-12 w-12 bg-muted rounded-lg flex items-center justify-center">
										<ImageIcon className="h-5 w-5 text-blue-500" />
									</div>
								) : (
									<div className="h-12 w-12 bg-muted rounded-lg flex items-center justify-center">
										<FileIcon
											className={`h-5 w-5 ${isPdf(doc.mimeType) ? "text-red-500" : "text-muted-foreground"}`}
										/>
									</div>
								)}
							</div>

							{/* File details */}
							<div className="flex-1 min-w-0">
								<div className="flex items-center gap-2 mb-0.5">
									<p className="text-sm font-medium text-foreground truncate">
										{doc.fileName}
									</p>
									<Badge
										variant="outline"
										className={`shrink-0 ${SOURCE_BADGE[doc.source].className}`}
									>
										{SOURCE_BADGE[doc.source].label}
									</Badge>
								</div>
								<div className="flex items-center gap-2">
									{doc.fileSize > 0 && (
										<>
											<p className="text-xs text-muted-foreground">
												{formatFileSize(doc.fileSize)}
											</p>
											<span className="text-xs text-muted-foreground">
												&middot;
											</span>
										</>
									)}
									<p className="text-xs text-muted-foreground">
										{formatDate(doc.uploadedAt)}
									</p>
									{doc.quoteNumber && (
										<>
											<span className="text-xs text-muted-foreground">
												&middot;
											</span>
											<p className="text-xs text-muted-foreground">
												Quote #{doc.quoteNumber}
											</p>
										</>
									)}
								</div>
							</div>

							{/* Actions */}
							<div className="flex items-center gap-1 shrink-0">
								{doc.downloadUrl && (
									<a
										href={doc.downloadUrl}
										target="_blank"
										rel="noopener noreferrer"
										className="p-1.5 rounded-md hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
										aria-label={`Download ${doc.fileName}`}
									>
										<Download className="h-4 w-4" />
									</a>
								)}
								{doc.source === "uploaded" && (
									<button
										onClick={() => handleDelete(doc)}
										className="p-1.5 rounded-md hover:bg-red-100 dark:hover:bg-red-900/30 text-muted-foreground hover:text-red-600 dark:hover:text-red-400 transition-colors"
										aria-label={`Delete ${doc.fileName}`}
									>
										<Trash2 className="h-4 w-4" />
									</button>
								)}
							</div>
						</div>
					))}
				</div>
			)}
		</Modal>
	);
}
