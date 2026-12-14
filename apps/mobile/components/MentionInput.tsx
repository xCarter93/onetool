import { useOrganization } from "@clerk/expo";
import { api } from "@onetool/backend/convex/_generated/api";
import type { Id } from "@onetool/backend/convex/_generated/dataModel";
import { useAction, useMutation } from "convex/react";
import * as FileSystem from "expo-file-system/legacy";
import { Paperclip, Send, X } from "lucide-react-native";
import { useRef, useState } from "react";
import {
	ActivityIndicator,
	Alert,
	Platform,
	Pressable,
	StyleSheet,
	Text,
	TextInput,
	View,
} from "react-native";
import { saveOffline, useOnlineAction } from "@/lib/offline/hooks";
import { useOffline } from "@/lib/offline/OfflineProvider";
import { useCachedQuery } from "@/lib/offline/useCachedQuery";
import { colors, fontFamily, radius, spacing } from "@/lib/theme";
import { pickUpload, uploadToConvex } from "@/lib/upload";

interface MentionInputProps {
	entityType: "client" | "project" | "quote";
	entityId: string;
	entityName: string;
	onMentionCreated?: () => void;
	initialMessage?: string;
	onMessageChange?: (text: string) => void;
	initialMentionedUsers?: { id: Id<"users">; name: string }[];
	onMentionedUsersChange?: (users: { id: Id<"users">; name: string }[]) => void;
}

interface AttachmentFile {
	tempId: string;
	name: string;
	size: number;
	uri: string;
	mimeType: string;
	storageId?: Id<"_storage">;
	uploading: boolean;
	error?: string;
}

export function MentionInput({
	entityType,
	entityId,
	entityName,
	onMentionCreated,
	initialMessage = "",
	onMessageChange,
	initialMentionedUsers = [],
	onMentionedUsersChange,
}: MentionInputProps) {
	const [message, setMessage] = useState(initialMessage);
	const [showUserList, setShowUserList] = useState(false);
	const [searchQuery, setSearchQuery] = useState("");
	const [mentionedUsers, setMentionedUsersState] = useState<
		{ id: Id<"users">; name: string }[]
	>(initialMentionedUsers);
	const setMentionedUsers = (
		updater:
			| { id: Id<"users">; name: string }[]
			| ((
					prev: { id: Id<"users">; name: string }[],
			  ) => { id: Id<"users">; name: string }[]),
	) => {
		const next =
			typeof updater === "function" ? updater(mentionedUsers) : updater;
		setMentionedUsersState(next);
		onMentionedUsersChange?.(next);
	};
	const [attachments, setAttachments] = useState<AttachmentFile[]>([]);
	const [cursorPosition, setCursorPosition] = useState(0);
	const inputRef = useRef<TextInput>(null);

	// Fetch organization members from Clerk
	const { memberships } = useOrganization({
		memberships: {
			infinite: true,
		},
	});

	// Fetch Convex users to map Clerk users to Convex user IDs
	const convexUsers = useCachedQuery(api.users.listByOrg, {});
	// Attachments are out of offline scope — this direct call stays for that path only.
	const createMention = useMutation(api.notifications.createMention);
	const syncUserFromClerk = useAction(api.users.syncUserFromClerk);
	const generateUploadUrl = useMutation(
		api.messageAttachments.generateUploadUrl,
	);
	const { online } = useOffline();
	const onlineAction = useOnlineAction();

	// Build a map of organization users with both Clerk and Convex data
	const organizationUsers =
		memberships?.data
			?.map((membership) => {
				const clerkUser = membership.publicUserData;
				if (!clerkUser || !clerkUser.userId) return null;

				const convexUser = convexUsers?.find(
					(u) =>
						u.email === clerkUser.identifier ||
						u.externalId === clerkUser.userId,
				);

				return {
					id: convexUser?._id || clerkUser.userId,
					name:
						clerkUser.firstName && clerkUser.lastName
							? `${clerkUser.firstName} ${clerkUser.lastName}`.trim()
							: clerkUser.identifier || "Unknown User",
					email: clerkUser.identifier || "",
					image: clerkUser.imageUrl || "",
					convexUserId: convexUser?._id,
				};
			})
			.filter((user): user is NonNullable<typeof user> => user !== null) || [];

	// Filter users based on search query
	const filteredUsers = organizationUsers.filter((user) =>
		user.name.toLowerCase().includes(searchQuery.toLowerCase()),
	);

	// Handle text input change
	const handleTextChange = (text: string) => {
		setMessage(text);
		onMessageChange?.(text);

		// Check for @ mentions
		const textBeforeCursor = text.slice(0, cursorPosition);
		const lastAtIndex = textBeforeCursor.lastIndexOf("@");

		if (lastAtIndex !== -1) {
			const searchText = textBeforeCursor.slice(lastAtIndex + 1);
			const lastMentionStart = textBeforeCursor.lastIndexOf("@[");
			const lastMentionEnd = textBeforeCursor.lastIndexOf("]");

			if (
				(lastMentionStart === -1 || lastMentionEnd > lastMentionStart) &&
				!searchText.includes(" ") &&
				!searchText.includes("[") &&
				!searchText.includes("]")
			) {
				setSearchQuery(searchText);
				setShowUserList(true);
			} else {
				setShowUserList(false);
			}
		} else {
			setShowUserList(false);
		}
	};

	// Handle user selection from dropdown
	const handleUserSelect = (
		userId: string,
		userName: string,
		convexUserId?: Id<"users">,
	) => {
		const textBeforeCursor = message.slice(0, cursorPosition);
		const lastAtIndex = textBeforeCursor.lastIndexOf("@");

		if (lastAtIndex !== -1) {
			const beforeAt = message.slice(0, lastAtIndex);
			const afterCursor = message.slice(cursorPosition);
			const newMessage = `${beforeAt}@[${userName}] ${afterCursor}`;

			const finalUserId = convexUserId || (userId as Id<"users">);
			setMentionedUsers((prev) => [
				...prev,
				{ id: finalUserId, name: userName },
			]);

			setMessage(newMessage);
			onMessageChange?.(newMessage);
			setShowUserList(false);
			setCursorPosition(lastAtIndex + userName.length + 4); // +4 for @[] and space

			// Refocus input
			inputRef.current?.focus();
		}
	};

	// Handle file selection
	const handleFileSelect = async () => {
		try {
			// Photo Library / Take Photo / Choose File — name + MIME already resolved.
			const files = await pickUpload({ multiple: true });
			if (files.length === 0) return;

			const validatedAttachments: AttachmentFile[] = [];

			for (const file of files) {
				const tempId = Math.random().toString(36);

				// Server rejects fileSize <= 0 — derive from disk when the source omits it.
				let size = file.size > 0 ? file.size : 0;
				if (size <= 0) {
					const info = await FileSystem.getInfoAsync(file.uri);
					size = info.exists ? info.size : 0;
				}

				// Validate file size (10MB limit)
				if (size > 10 * 1024 * 1024) {
					Alert.alert("File too large", `${file.name} exceeds 10MB limit`);
					continue;
				}

				validatedAttachments.push({
					tempId,
					name: file.name,
					size,
					uri: file.uri,
					mimeType: file.mimeType,
					uploading: false,
					error: undefined,
				});
			}

			setAttachments((prev) => [...prev, ...validatedAttachments]);

			// Start uploading files
			for (const attachment of validatedAttachments) {
				const { tempId } = attachment;

				setAttachments((prev) =>
					prev.map((a) =>
						a.tempId === tempId ? { ...a, uploading: true } : a,
					),
				);

				try {
					const uploadUrl = await generateUploadUrl();

					const storageId = await uploadToConvex(uploadUrl, {
						uri: attachment.uri,
						mimeType: attachment.mimeType,
					});

					setAttachments((prev) =>
						prev.map((a) =>
							a.tempId === tempId
								? {
										...a,
										uploading: false,
										storageId: storageId as Id<"_storage">,
									}
								: a,
						),
					);
				} catch (error) {
					console.error("File upload error:", error);
					setAttachments((prev) =>
						prev.map((a) =>
							a.tempId === tempId
								? { ...a, uploading: false, error: "Upload failed" }
								: a,
						),
					);
				}
			}
		} catch (error) {
			console.error("Document picker error:", error);
		}
	};

	// Remove attachment
	const handleRemoveAttachment = (tempId: string) => {
		setAttachments((prev) => prev.filter((a) => a.tempId !== tempId));
	};

	// Format file size
	const formatFileSize = (bytes: number): string => {
		if (bytes === 0) return "0 Bytes";
		const k = 1024;
		const sizes = ["Bytes", "KB", "MB"];
		const i = Math.floor(Math.log(bytes) / Math.log(k));
		return Math.round((bytes / Math.pow(k, i)) * 100) / 100 + " " + sizes[i];
	};

	// Handle form submission
	const handleSubmit = async () => {
		if (!message.trim()) {
			Alert.alert("Error", "Please enter a message");
			return;
		}

		if (attachments.some((a) => a.uploading)) {
			Alert.alert("Error", "Please wait for files to finish uploading");
			return;
		}

		if (attachments.some((a) => a.error)) {
			Alert.alert("Error", "Please remove files with errors");
			return;
		}

		try {
			// Prepare attachment data
			const attachmentData = attachments
				.filter((a) => a.storageId)
				.map((a) => ({
					storageId: a.storageId!,
					fileName: a.name,
					fileSize: a.size,
					mimeType: a.mimeType,
				}));

			// Resolve every mentioned user to a Convex user id (syncing from Clerk
			// for anyone not yet in Convex). No mentions is allowed — that posts to
			// the feed without notifying anyone.
			const mentionedUserIds: Id<"users">[] = [];
			for (const mentionedUser of mentionedUsers) {
				const user = organizationUsers.find(
					(u) =>
						u.convexUserId === mentionedUser.id || u.id === mentionedUser.id,
				);

				if (!user) {
					// Abort rather than silently posting without tagging them.
					throw new Error(
						`Could not find "${mentionedUser.name}" to tag. Remove the mention and try again.`,
					);
				}

				let convexUserId = user.convexUserId;

				if (!convexUserId) {
					// syncUserFromClerk is a live server call — offline it would hang
					// rather than fail, so refuse the resolution instead of awaiting it.
					if (!online) {
						throw new Error(
							`Can't tag "${mentionedUser.name}" offline. Remove the mention or reconnect.`,
						);
					}
					// Verified against Clerk server-side; null means "not a member of
					// this org", so the mention can't be resolved.
					convexUserId =
						(await syncUserFromClerk({ clerkUserId: user.id })) ?? undefined;
				}

				if (!convexUserId) {
					throw new Error(
						`Could not find "${mentionedUser.name}" to tag. Remove the mention and try again.`,
					);
				}

				mentionedUserIds.push(convexUserId);
			}

			const args = {
				mentionedUserIds:
					mentionedUserIds.length > 0 ? mentionedUserIds : undefined,
				message,
				entityType,
				entityId,
				entityName,
				attachments: attachmentData.length > 0 ? attachmentData : undefined,
			};

			// Attachments already needed a connection to upload — the send itself
			// stays online-gated too. No attachments: queue it (Tier 3, append-only).
			if (attachmentData.length > 0) {
				if (!online) {
					onlineAction("Sending this message", () => {});
					return;
				}
				await createMention(args);
			} else {
				const ok = await saveOffline("notifications.createMention", args, {
					display: { title: `Message: ${entityName}` },
				});
				if (!ok) return;
			}

			// Clear form
			setMessage("");
			onMessageChange?.("");
			setMentionedUsers([]);
			setAttachments([]);

			if (attachmentData.length > 0) Alert.alert("Success", "Message sent!");
			onMentionCreated?.();
		} catch (error) {
			const errorMessage =
				error instanceof Error ? error.message : "Failed to send message";
			Alert.alert("Error", errorMessage);
		}
	};

	return (
		<View style={styles.container}>
			{/* User list dropdown */}
			{showUserList && filteredUsers.length > 0 && (
				<View style={styles.userList}>
					{filteredUsers.slice(0, 5).map((user) => (
						<Pressable
							key={user.id}
							style={styles.userItem}
							onPress={() =>
								handleUserSelect(user.id, user.name, user.convexUserId)
							}
						>
							<View style={styles.userAvatar}>
								<Text style={styles.userAvatarText}>
									{user.name.slice(0, 2).toUpperCase()}
								</Text>
							</View>
							<View style={styles.userInfo}>
								<Text style={styles.userName}>{user.name}</Text>
								<Text style={styles.userEmail} numberOfLines={1}>
									{user.email}
								</Text>
							</View>
						</Pressable>
					))}
				</View>
			)}

			{/* Attachments preview */}
			{attachments.length > 0 && (
				<View style={styles.attachmentsList}>
					{attachments.map((attachment) => (
						<View key={attachment.tempId} style={styles.attachmentChip}>
							<Text style={styles.attachmentName} numberOfLines={1}>
								{attachment.name}
							</Text>
							<Text style={styles.attachmentSize}>
								{formatFileSize(attachment.size)}
							</Text>
							{attachment.uploading ? (
								<ActivityIndicator size="small" color={colors.primary} />
							) : attachment.error ? (
								<Text style={styles.attachmentError}>✕</Text>
							) : (
								<Pressable
									onPress={() => handleRemoveAttachment(attachment.tempId)}
									hitSlop={8}
								>
									<X size={16} color={colors.mutedForeground} />
								</Pressable>
							)}
						</View>
					))}
				</View>
			)}

			{/* Mentioned users indicator */}
			{mentionedUsers.length > 0 && (
				<View style={styles.mentionedIndicator}>
					<Text style={styles.mentionedText}>
						Mentioning: {mentionedUsers.map((u) => u.name).join(", ")}
					</Text>
				</View>
			)}

			{/* Input row */}
			<View style={styles.inputRow}>
				<TextInput
					ref={inputRef}
					style={styles.textInput}
					value={message}
					onChangeText={handleTextChange}
					onSelectionChange={(event) =>
						setCursorPosition(event.nativeEvent.selection.start)
					}
					placeholder="Type @ to mention someone..."
					placeholderTextColor={colors.mutedForeground}
					multiline
					textAlignVertical="top"
					numberOfLines={3}
				/>
				<View style={styles.actions}>
					<Pressable
						onPress={() => onlineAction("Attaching a file", handleFileSelect)}
						style={styles.actionButton}
					>
						<Paperclip size={20} color={colors.foreground} />
					</Pressable>
					<Pressable
						onPress={handleSubmit}
						style={[
							styles.sendButton,
							(!message.trim() ||
								attachments.some((a) => a.uploading || a.error)) &&
								styles.sendButtonDisabled,
						]}
						disabled={
							!message.trim() || attachments.some((a) => a.uploading || a.error)
						}
					>
						<Send size={18} color="#ffffff" />
					</Pressable>
				</View>
			</View>
		</View>
	);
}

const styles = StyleSheet.create({
	container: {
		gap: spacing.xs,
	},
	userList: {
		backgroundColor: colors.card,
		borderRadius: radius.md,
		borderWidth: 1,
		borderColor: colors.border,
		maxHeight: 200,
		marginBottom: spacing.xs,
	},
	userItem: {
		flexDirection: "row",
		alignItems: "center",
		gap: spacing.sm,
		padding: spacing.sm,
		borderBottomWidth: 1,
		borderBottomColor: colors.border,
	},
	userAvatar: {
		width: 32,
		height: 32,
		borderRadius: 16,
		backgroundColor: colors.primary,
		alignItems: "center",
		justifyContent: "center",
	},
	userAvatarText: {
		fontSize: 11,
		fontFamily: fontFamily.semibold,
		color: "#ffffff",
	},
	userInfo: {
		flex: 1,
		minWidth: 0,
	},
	userName: {
		fontSize: 12,
		fontFamily: fontFamily.medium,
		color: colors.foreground,
	},
	userEmail: {
		fontSize: 11,
		fontFamily: fontFamily.regular,
		color: colors.mutedForeground,
	},
	attachmentsList: {
		flexDirection: "row",
		flexWrap: "wrap",
		gap: spacing.xs,
		marginBottom: spacing.xs,
	},
	attachmentChip: {
		flexDirection: "row",
		alignItems: "center",
		gap: spacing.xs,
		backgroundColor: colors.muted,
		paddingHorizontal: spacing.sm,
		paddingVertical: spacing.xs,
		borderRadius: radius.sm,
		maxWidth: 200,
	},
	attachmentName: {
		flex: 1,
		fontSize: 11,
		fontFamily: fontFamily.medium,
		color: colors.foreground,
	},
	attachmentSize: {
		fontSize: 10,
		fontFamily: fontFamily.regular,
		color: colors.mutedForeground,
	},
	attachmentError: {
		fontSize: 11,
		color: "#ef4444",
	},
	mentionedIndicator: {
		backgroundColor: "rgba(0, 166, 244, 0.08)",
		padding: spacing.xs,
		borderRadius: radius.sm,
		marginBottom: spacing.xs,
	},
	mentionedText: {
		fontSize: 11,
		fontFamily: fontFamily.medium,
		color: colors.primary,
	},
	inputRow: {
		flexDirection: "row",
		alignItems: "flex-end",
		gap: spacing.sm,
	},
	textInput: {
		flex: 1,
		minHeight: 80,
		maxHeight: 120,
		backgroundColor: colors.card,
		borderRadius: radius.md,
		borderWidth: 1,
		borderColor: colors.border,
		paddingHorizontal: spacing.sm,
		paddingVertical: spacing.sm,
		fontSize: 13,
		fontFamily: fontFamily.regular,
		letterSpacing: 0, // RN#42589: pin kern so iOS placeholder can't randomly letter-space
		color: colors.foreground,
	},
	actions: {
		gap: spacing.xs,
	},
	actionButton: {
		width: 40,
		height: 40,
		borderRadius: radius.md,
		backgroundColor: colors.card,
		borderWidth: 1,
		borderColor: colors.border,
		alignItems: "center",
		justifyContent: "center",
	},
	sendButton: {
		width: 40,
		height: 40,
		borderRadius: radius.md,
		backgroundColor: colors.primary,
		alignItems: "center",
		justifyContent: "center",
	},
	sendButtonDisabled: {
		opacity: 0.5,
	},
});
