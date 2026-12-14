import { api } from "@onetool/backend/convex/_generated/api";
import type { Id } from "@onetool/backend/convex/_generated/dataModel";
import { useMutation, useQuery } from "convex/react";
import * as FileSystem from "expo-file-system/legacy";
import { Download, FileText, Upload } from "lucide-react-native";
import { useState } from "react";
import {
	ActivityIndicator,
	Linking,
	Pressable,
	StyleSheet,
	Text,
	View,
	type ViewStyle,
} from "react-native";
import { Button, Card } from "@/components/ui";
import { fontFamily, radii, useTokens } from "@/lib/theme";
import { pickUpload, uploadToConvex } from "@/lib/upload";
import { usePermissions } from "@/lib/use-permissions";

// The record a documents section hangs off. Project and client documents are
// separate backend tables with mirrored APIs.
export type DocumentTarget =
	| { kind: "project"; id: Id<"projects"> }
	| { kind: "client"; id: Id<"clients"> };

type RecordDocument = {
	_id: Id<"projectDocuments"> | Id<"clientDocuments">;
	name: string;
	fileName: string;
	fileSize: number;
	mimeType: string;
	uploadedAt: number;
	downloadUrl: string | null;
};

type CreateArgs = {
	name: string;
	fileName: string;
	fileSize: number;
	mimeType: string;
	storageId: Id<"_storage">;
};

// Matches StorageConfig.MAX_FILE_SIZE in packages/backend/convex/lib/storage.ts.
const MAX_FILE_SIZE = 10 * 1024 * 1024;

const formatFileSize = (bytes: number): string => {
	if (bytes <= 0) return "0 Bytes";
	const k = 1024;
	const sizes = ["Bytes", "KB", "MB", "GB"];
	let i = Math.floor(Math.log(bytes) / Math.log(k));
	i = Math.min(i, sizes.length - 1);
	return Math.round((bytes / Math.pow(k, i)) * 100) / 100 + " " + sizes[i];
};

const formatDate = (timestamp: number): string =>
	new Date(timestamp).toLocaleDateString("en-US", {
		year: "numeric",
		month: "short",
		day: "numeric",
	});

export function RecordDocuments({
	target,
	style,
}: {
	target: DocumentTarget;
	/** Flattens the card chrome (e.g. inside a canvas Panel row). */
	style?: ViewStyle;
}) {
	// Branch into per-table variants so each keeps a static set of hooks and
	// exact create-arg types (projectId vs clientId).
	return target.kind === "project" ? (
		<ProjectVariant projectId={target.id} style={style} />
	) : (
		<ClientVariant clientId={target.id} style={style} />
	);
}

function ProjectVariant({
	projectId,
	style,
}: {
	projectId: Id<"projects">;
	style?: ViewStyle;
}) {
	const { can, isLoading: permsLoading } = usePermissions();
	// The list queries call requireLevel("documents", "view") and THROW on denial —
	// an unguarded useQuery would drop the screen into the root ErrorBoundary.
	const docsResult = useQuery(
		api.projectDocuments.listByProject,
		projectId && can("documents", "view") ? { projectId } : "skip",
	);
	const generateUploadUrl = useMutation(api.projectDocuments.generateUploadUrl);
	const createDoc = useMutation(api.projectDocuments.create);

	return (
		<DocumentsCard
			docs={docsResult}
			// The caller renders its own PanelHeader above this card.
			title={() => null}
			generateUploadUrl={generateUploadUrl}
			createDoc={(args) => createDoc({ projectId, ...args })}
			canUpload={permsLoading || can("documents", "modify")}
			style={style}
		/>
	);
}

function ClientVariant({
	clientId,
	style,
}: {
	clientId: Id<"clients">;
	style?: ViewStyle;
}) {
	const { can, isLoading: permsLoading } = usePermissions();
	const docsResult = useQuery(
		api.clientDocuments.listByClient,
		clientId && can("documents", "view") ? { clientId } : "skip",
	);
	const generateUploadUrl = useMutation(api.clientDocuments.generateUploadUrl);
	const createDoc = useMutation(api.clientDocuments.create);

	return (
		<DocumentsCard
			docs={docsResult}
			// The caller renders its own PanelHeader above this card.
			title={() => null}
			generateUploadUrl={generateUploadUrl}
			createDoc={(args) => createDoc({ clientId, ...args })}
			canUpload={permsLoading || can("documents", "modify")}
			style={style}
		/>
	);
}

function DocumentsCard({
	docs: docsResult,
	title,
	generateUploadUrl,
	createDoc,
	canUpload,
	style,
}: {
	docs: RecordDocument[] | undefined;
	title: (count: number) => string | null;
	generateUploadUrl: () => Promise<string>;
	createDoc: (args: CreateArgs) => Promise<unknown>;
	canUpload: boolean;
	style?: ViewStyle;
}) {
	const t = useTokens();
	const [uploading, setUploading] = useState(false);
	const [uploadError, setUploadError] = useState<string | null>(null);

	const loading = docsResult === undefined;
	const docs = docsResult ?? [];

	const handleUpload = async () => {
		setUploadError(null);
		try {
			// Photo Library / Take Photo / Choose File — all normalized to one shape.
			const [file] = await pickUpload({ multiple: false });
			if (!file) return;

			setUploading(true);

			// Server rejects fileSize <= 0 — derive from disk when the source omits it.
			let fileSize = file.size > 0 ? file.size : 0;
			if (fileSize <= 0) {
				const info = await FileSystem.getInfoAsync(file.uri);
				fileSize = info.exists ? info.size : 0;
			}
			if (fileSize > MAX_FILE_SIZE) {
				setUploadError("Files must be under 10 MB.");
				return;
			}
			if (fileSize <= 0) {
				setUploadError("Couldn't read that file. Try another one.");
				return;
			}

			const uploadUrl = await generateUploadUrl();
			const storageId = await uploadToConvex(uploadUrl, {
				uri: file.uri,
				mimeType: file.mimeType,
			});

			await createDoc({
				name: file.name,
				fileName: file.name,
				fileSize,
				mimeType: file.mimeType,
				storageId,
			});
			// The list query is reactive — it auto-refreshes after create.
		} catch (error) {
			console.error("Document upload error:", error);
			setUploadError("Upload failed. Try again.");
		} finally {
			setUploading(false);
		}
	};

	// Hide, don't dim — matches the house convention for permission-gated actions.
	const uploadButton = !canUpload ? null : (
		<View style={styles.uploadRow}>
			{uploading ? (
				<View style={styles.uploadingRow}>
					<ActivityIndicator size="small" color={t.accent} />
					<Text style={[styles.uploadingText, { color: t.mutedForeground }]}>
						Uploading…
					</Text>
				</View>
			) : (
				<Button
					title="Upload document"
					variant="secondary"
					icon={<Upload size={16} color={t.ink} />}
					onPress={handleUpload}
				/>
			)}
			{uploadError ? (
				<Text style={[styles.errorText, { color: t.danger }]}>
					{uploadError}
				</Text>
			) : null}
		</View>
	);

	const handleDocumentPress = async (doc: RecordDocument) => {
		// downloadUrl can be null when the storage ref is missing — never call
		// Linking.openURL(null).
		if (!doc.downloadUrl) return;
		try {
			const canOpen = await Linking.canOpenURL(doc.downloadUrl);
			if (canOpen) await Linking.openURL(doc.downloadUrl);
		} catch (error) {
			console.error("Failed to open document:", error);
		}
	};

	const heading = (count: number) => {
		const text = title(count);
		return text ? (
			<Text style={[styles.cardTitle, { color: t.ink }]}>{text}</Text>
		) : null;
	};

	if (loading) {
		return (
			<Card style={style}>
				{heading(0)}
				<View style={styles.loadingContainer}>
					<ActivityIndicator size="small" color={t.accent} />
					<Text style={[styles.loadingText, { color: t.mutedForeground }]}>
						Loading documents...
					</Text>
				</View>
			</Card>
		);
	}

	if (docs.length === 0) {
		return (
			<Card style={style}>
				{heading(0)}
				<View style={styles.emptyContainer}>
					<View style={[styles.emptyIcon, { backgroundColor: t.secondary }]}>
						<FileText size={20} color={t.sub} strokeWidth={2} />
					</View>
					<Text style={[styles.emptyTitle, { color: t.ink }]}>
						No documents yet
					</Text>
					{uploadButton}
				</View>
			</Card>
		);
	}

	return (
		<Card style={style}>
			{heading(docs.length)}
			<View style={styles.documentsList}>
				{docs.map((doc) => {
					const openable = !!doc.downloadUrl;
					return (
						<Pressable
							key={doc._id}
							style={({ pressed }) => [
								styles.documentItem,
								{ backgroundColor: t.surface, borderColor: t.line },
								pressed && openable && styles.documentItemPressed,
							]}
							onPress={() => handleDocumentPress(doc)}
							disabled={!openable}
						>
							<View style={[styles.documentIcon, { backgroundColor: t.card }]}>
								<FileText size={20} color={t.mutedForeground} />
							</View>

							<View style={styles.documentInfo}>
								<Text
									style={[styles.documentName, { color: t.ink }]}
									numberOfLines={2}
								>
									{doc.name || doc.fileName}
								</Text>
								<View style={styles.documentMeta}>
									{doc.fileSize > 0 && (
										<>
											<Text
												style={[
													styles.documentMetaText,
													{ color: t.mutedForeground },
												]}
											>
												{formatFileSize(doc.fileSize)}
											</Text>
											<Text
												style={[
													styles.documentMetaSeparator,
													{ color: t.mutedForeground },
												]}
											>
												•
											</Text>
										</>
									)}
									<Text
										style={[
											styles.documentMetaText,
											{ color: t.mutedForeground },
										]}
									>
										{formatDate(doc.uploadedAt)}
									</Text>
								</View>
							</View>

							<View style={styles.downloadIndicator}>
								{openable ? (
									<Download size={16} color={t.accent} />
								) : (
									<Text
										style={[
											styles.unavailableText,
											{ color: t.mutedForeground },
										]}
									>
										Unavailable
									</Text>
								)}
							</View>
						</Pressable>
					);
				})}
			</View>
			{uploadButton}
		</Card>
	);
}

const styles = StyleSheet.create({
	cardTitle: {
		fontSize: 14,
		fontFamily: fontFamily.semibold,
	},
	loadingContainer: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "center",
		gap: 8,
		paddingVertical: 24,
	},
	loadingText: {
		fontSize: 12,
		fontFamily: fontFamily.regular,
	},
	// Matches the canvas EmptyPanel so stacked empty panels read as one set.
	emptyContainer: {
		alignItems: "center",
		paddingVertical: 28,
		paddingHorizontal: 20,
		gap: 6,
	},
	emptyIcon: {
		width: 40,
		height: 40,
		borderRadius: radii.card,
		alignItems: "center",
		justifyContent: "center",
		marginBottom: 4,
	},
	emptyTitle: {
		fontSize: 15,
		fontFamily: fontFamily.semibold,
		textAlign: "center",
		marginBottom: 2,
	},
	documentsList: {
		gap: 8,
		marginTop: 12,
	},
	documentItem: {
		flexDirection: "row",
		alignItems: "center",
		gap: 8,
		padding: 8,
		borderRadius: radii.rSm,
		borderWidth: 1,
	},
	documentItemPressed: {
		opacity: 0.7,
	},
	documentIcon: {
		width: 40,
		height: 40,
		borderRadius: radii.md,
		alignItems: "center",
		justifyContent: "center",
	},
	documentInfo: {
		flex: 1,
		minWidth: 0,
	},
	documentName: {
		fontSize: 12,
		fontFamily: fontFamily.medium,
		marginBottom: 2,
	},
	documentMeta: {
		flexDirection: "row",
		alignItems: "center",
		flexWrap: "wrap",
	},
	documentMetaText: {
		fontSize: 11,
		fontFamily: fontFamily.regular,
	},
	documentMetaSeparator: {
		fontSize: 11,
		marginHorizontal: 4,
	},
	downloadIndicator: {
		minWidth: 24,
		height: 24,
		alignItems: "center",
		justifyContent: "center",
	},
	unavailableText: {
		fontSize: 10,
		fontFamily: fontFamily.medium,
	},
	uploadRow: {
		marginTop: 12,
		gap: 8,
		alignItems: "center",
	},
	uploadingRow: {
		flexDirection: "row",
		alignItems: "center",
		gap: 8,
		paddingVertical: 12,
	},
	uploadingText: {
		fontSize: 12,
		fontFamily: fontFamily.medium,
	},
	errorText: {
		fontSize: 11,
		fontFamily: fontFamily.medium,
	},
});
