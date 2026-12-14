"use client";

import { api } from "@onetool/backend/convex/_generated/api";
import type { Id } from "@onetool/backend/convex/_generated/dataModel";
import type { JSONContent } from "@tiptap/react";
import { useMutation, useQuery } from "convex/react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useToast } from "@/hooks/use-toast";
import { copyToClipboard } from "@/lib/clipboard";
import {
	DEFAULT_COMMUNITY_ACCENT,
	normalizeAccent,
} from "@/lib/community-accent";
import {
	DEFAULT_PAGE_LAYOUT,
	type PageLayout,
	resolvePageLayout,
} from "@/lib/community-layouts";
import {
	type CommunitySectionId,
	type CommunitySectionSetting,
	hasRichTextContent,
	resolveSectionConfig,
} from "@/lib/community-sections";
import {
	type CommunityColorMode,
	DEFAULT_COMMUNITY_COLOR_MODE,
	resolveColorMode,
} from "@/lib/community-theme";
import { convexErrorMessage } from "@/lib/convex-error";
import { isValidUrl as isValidSocialUrl } from "@/lib/validators";

// The banner is the one full-bleed image on the page, so it comes off a camera
// or a designer far more often than the avatar or a gallery thumbnail does.
const MAX_BANNER_SIZE = 10 * 1024 * 1024;
const MAX_AVATAR_SIZE = 2 * 1024 * 1024;
const MAX_GALLERY_IMAGE_SIZE = 5 * 1024 * 1024;
export const MAX_GALLERY_IMAGES = 5;

export const MAX_FAQ_ITEMS = 12;
export const MAX_FAQ_QUESTION_LENGTH = 200;
export const MAX_FAQ_ANSWER_LENGTH = 1200;
export const MAX_TEAM_MEMBERS = 12;
export const MAX_TEAM_NAME_LENGTH = 80;
export const MAX_TEAM_ROLE_LENGTH = 80;
export const MAX_TEAM_BIO_LENGTH = 400;

export const MAX_SERVICE_TAGS = 8;
export const MAX_SERVICE_TAG_LENGTH = 40;
export const MAX_TIER_FEATURES = 6;
export const MAX_TIER_FEATURE_LENGTH = 80;

/** Trims, length-caps, case-insensitively dedupes, and caps count — mirrors the backend validator. */
export function normalizeServiceTags(tags: string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const raw of tags) {
		const trimmed = raw.trim().slice(0, MAX_SERVICE_TAG_LENGTH);
		if (!trimmed) continue;
		const key = trimmed.toLowerCase();
		if (seen.has(key)) continue;
		if (result.length >= MAX_SERVICE_TAGS) break;
		seen.add(key);
		result.push(trimmed);
	}
	return result;
}

/** Drops blanks, length-caps, and caps count — mirrors the backend validator. */
function sanitizeTierFeatures(features: string[]): string[] {
	const result: string[] = [];
	for (const raw of features) {
		const trimmed = raw.trim().slice(0, MAX_TIER_FEATURE_LENGTH);
		if (!trimmed) continue;
		if (result.length >= MAX_TIER_FEATURES) break;
		result.push(trimmed);
	}
	return result;
}

/** Shapes a form tier into the upsert payload shape, sanitizing features. */
export function mapTierForSave(tier: {
	name: string;
	price: string;
	description: string;
	features: string[];
	highlighted: boolean;
}) {
	const sanitizedFeatures = sanitizeTierFeatures(tier.features);
	return {
		name: tier.name,
		price: tier.price,
		description: tier.description || undefined,
		features: sanitizedFeatures.length > 0 ? sanitizedFeatures : undefined,
		highlighted: tier.highlighted || undefined,
	};
}

export type PricingMode = "structured" | "richText";
export type SectionId =
	| "mainSettings"
	| "design"
	| "businessInfo"
	| "bio"
	| "imageGallery"
	| "services"
	| "pricing"
	| "faq"
	| "team";

export interface PricingTier {
	name: string;
	price: string;
	description: string;
	features: string[];
	highlighted: boolean;
}

export interface FaqItem {
	question: string;
	answer: string;
}

export interface TeamMember {
	name: string;
	role: string;
	bio: string;
	photoStorageId?: Id<"_storage">;
	/** Resolved for the editor only; the mutation stores the id, not the URL. */
	photoUrl?: string | null;
}

export interface GalleryItem {
	storageId: Id<"_storage">;
	sortOrder: number;
	url?: string | null;
}

export interface DaySchedule {
	day: string;
	open: string;
	close: string;
	isClosed: boolean;
}

export type SocialLinks = {
	facebook?: string;
	instagram?: string;
	nextdoor?: string;
	youtube?: string;
	linkedin?: string;
	yelp?: string;
	google?: string;
};

const DAYS_OF_WEEK = [
	"Monday",
	"Tuesday",
	"Wednesday",
	"Thursday",
	"Friday",
	"Saturday",
	"Sunday",
] as const;

const DEFAULT_SCHEDULE: DaySchedule[] = DAYS_OF_WEEK.map((day) => ({
	day,
	open: "09:00",
	close: "17:00",
	isClosed: false,
}));

const EMPTY_SOCIAL_LINKS: SocialLinks = {};

interface Snapshot {
	mainSettings: string;
	design: string;
	businessInfo: string;
	bio: string;
	imageGallery: string;
	services: string;
	pricing: string;
	faq: string;
	team: string;
}

/**
 * The four sections a page needs before publishing makes sense. Everything
 * else has a working default or auto-hides when empty. Advisory only — the
 * Publish button never gates on this.
 */
export const ESSENTIAL_SECTION_IDS: readonly SectionId[] = [
	"mainSettings",
	"businessInfo",
	"bio",
	"services",
];

// Essentials first, in both this list and the rendered form — the rail groups
// by slicing this order, and the scrollspy needs rail order to match DOM order.
export const SECTION_LIST: Array<{ id: SectionId; label: string }> = [
	{ id: "mainSettings", label: "Main Page Settings" },
	{ id: "businessInfo", label: "Business Info" },
	{ id: "bio", label: "Bio" },
	{ id: "services", label: "Services" },
	{ id: "design", label: "Design" },
	{ id: "imageGallery", label: "Image Gallery" },
	{ id: "pricing", label: "Pricing" },
	{ id: "faq", label: "Common Questions" },
	{ id: "team", label: "Team" },
];

function createSnapshot({
	pageTitle,
	tagline,
	slug,
	metaDescription,
	isPublic,
	bannerStorageId,
	avatarStorageId,
	bioContent,
	servicesContent,
	draftServiceTags,
	pricingMode,
	pricingContent,
	pricingTiers,
	galleryItems,
	ownerName,
	ownerTitle,
	isLicensed,
	isBonded,
	isInsured,
	yearEstablished,
	licenseNumber,
	certifications,
	byAppointmentOnly,
	businessSchedule,
	socialLinks,
	layout,
	colorMode,
	accent,
	sectionConfig,
	faqItems,
	teamMembers,
}: {
	pageTitle: string;
	tagline: string;
	slug: string;
	metaDescription: string;
	isPublic: boolean;
	bannerStorageId: Id<"_storage"> | null;
	avatarStorageId: Id<"_storage"> | null;
	bioContent: JSONContent | undefined;
	servicesContent: JSONContent | undefined;
	draftServiceTags: string[];
	pricingMode: PricingMode;
	pricingContent: JSONContent | undefined;
	pricingTiers: PricingTier[];
	galleryItems: Array<{ storageId: Id<"_storage">; sortOrder: number }>;
	ownerName: string;
	ownerTitle: string;
	isLicensed: boolean;
	isBonded: boolean;
	isInsured: boolean;
	yearEstablished: number | undefined;
	licenseNumber: string;
	certifications: string[];
	byAppointmentOnly: boolean;
	businessSchedule: DaySchedule[];
	socialLinks: SocialLinks;
	layout: PageLayout;
	colorMode: CommunityColorMode;
	accent: string;
	sectionConfig: CommunitySectionSetting[];
	faqItems: FaqItem[];
	teamMembers: TeamMember[];
}): Snapshot {
	return {
		mainSettings: JSON.stringify({
			pageTitle,
			tagline,
			slug,
			metaDescription,
			isPublic,
			bannerStorageId,
			avatarStorageId,
		}),
		// Layout, light/dark and the section list are one dirty unit: they are
		// the three tabs of a single Design step.
		design: JSON.stringify({ layout, colorMode, accent, sectionConfig }),
		businessInfo: JSON.stringify({
			ownerName,
			ownerTitle,
			isLicensed,
			isBonded,
			isInsured,
			yearEstablished,
			licenseNumber,
			certifications,
			byAppointmentOnly,
			businessSchedule,
			socialLinks,
		}),
		bio: JSON.stringify(bioContent ?? null),
		imageGallery: JSON.stringify(
			galleryItems.map((item, index) => ({
				storageId: item.storageId,
				sortOrder: item.sortOrder ?? index,
			})),
		),
		services: JSON.stringify({
			content: servicesContent ?? null,
			tags: draftServiceTags,
		}),
		pricing: JSON.stringify({
			pricingMode,
			pricingContent: pricingContent ?? null,
			pricingTiers,
		}),
		faq: JSON.stringify(faqItems),
		// photoUrl is resolved for display and never stored, so it must not count
		// as an edit — a URL that comes back different would read as unsaved work.
		team: JSON.stringify(
			teamMembers.map((member) => ({
				name: member.name,
				role: member.role,
				bio: member.bio,
				photoStorageId: member.photoStorageId ?? null,
			})),
		),
	};
}

/**
 * The editor keeps every field as a string so inputs stay controlled; the
 * mutation wants absent rather than empty, and has no use for a resolved URL.
 */
function cleanFaqItems(items: FaqItem[]) {
	return items
		.filter((item) => item.question.trim() && item.answer.trim())
		.map((item) => ({
			question: item.question.trim(),
			answer: item.answer.trim(),
		}));
}

function cleanTeamMembers(members: TeamMember[]) {
	return members
		.filter((member) => member.name.trim())
		.map((member) => ({
			name: member.name.trim(),
			role: member.role.trim() || undefined,
			bio: member.bio.trim() || undefined,
			photoStorageId: member.photoStorageId,
		}));
}

export function useCommunityPageForm() {
	const router = useRouter();
	const toast = useToast();

	// Convex queries
	const communityPage = useQuery(api.communityPages.get);
	const organization = useQuery(api.organizations.get);

	// Convex mutations
	const upsert = useMutation(api.communityPages.upsert);
	const publishMutation = useMutation(api.communityPages.publish);
	const generateUploadUrl = useMutation(api.communityPages.generateUploadUrl);
	const deleteBanner = useMutation(api.communityPages.deleteBannerImage);
	const deleteAvatar = useMutation(api.communityPages.deleteAvatarImage);

	// State
	const [pageTitle, setPageTitle] = useState("");
	const [tagline, setTagline] = useState("");
	const [slug, setSlug] = useState("");
	const [metaDescription, setMetaDescription] = useState("");
	const [isPublic, setIsPublic] = useState(false);
	const [bioContent, setBioContent] = useState<JSONContent | undefined>();
	const [servicesContent, setServicesContent] = useState<
		JSONContent | undefined
	>();
	const [draftServiceTags, setDraftServiceTags] = useState<string[]>([]);
	const [pricingMode, setPricingMode] = useState<PricingMode>("richText");
	const [pricingContent, setPricingContent] = useState<
		JSONContent | undefined
	>();
	const [pricingTiers, setPricingTiers] = useState<PricingTier[]>([]);
	const [layout, setLayout] = useState<PageLayout>(DEFAULT_PAGE_LAYOUT);
	const [accent, setAccent] = useState<string>(DEFAULT_COMMUNITY_ACCENT);
	const [colorMode, setColorMode] = useState<CommunityColorMode>(
		DEFAULT_COMMUNITY_COLOR_MODE,
	);
	const [sectionConfig, setSectionConfig] = useState<CommunitySectionSetting[]>(
		() => resolveSectionConfig(),
	);

	const [bannerUrl, setBannerUrl] = useState<string | null>(null);
	const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
	const [bannerStorageId, setBannerStorageId] = useState<Id<"_storage"> | null>(
		null,
	);
	const [avatarStorageId, setAvatarStorageId] = useState<Id<"_storage"> | null>(
		null,
	);
	const [galleryItems, setGalleryItems] = useState<GalleryItem[]>([]);
	const [faqItems, setFaqItems] = useState<FaqItem[]>([]);
	const [teamMembers, setTeamMembers] = useState<TeamMember[]>([]);

	// Business info state
	const [ownerName, setOwnerName] = useState("");
	const [ownerTitle, setOwnerTitle] = useState("");
	const [isLicensed, setIsLicensed] = useState(false);
	const [isBonded, setIsBonded] = useState(false);
	const [isInsured, setIsInsured] = useState(false);
	const [yearEstablished, setYearEstablished] = useState<number | undefined>(
		undefined,
	);
	const [licenseNumber, setLicenseNumber] = useState("");
	const [certifications, setCertifications] = useState<string[]>([]);
	const [byAppointmentOnly, setByAppointmentOnly] = useState(false);
	const [businessSchedule, setBusinessSchedule] =
		useState<DaySchedule[]>(DEFAULT_SCHEDULE);
	const [socialLinks, setSocialLinks] =
		useState<SocialLinks>(EMPTY_SOCIAL_LINKS);

	const [isSaving, setIsSaving] = useState(false);
	const [isPublishing, setIsPublishing] = useState(false);
	const [isUploadingBanner, setIsUploadingBanner] = useState(false);
	const [isUploadingAvatar, setIsUploadingAvatar] = useState(false);
	const [isUploadingGallery, setIsUploadingGallery] = useState(false);
	const [uploadingTeamPhotoAt, setUploadingTeamPhotoAt] = useState<
		number | null
	>(null);
	// Mirrors the state so the upload callback can reject an overlapping start
	// synchronously, before React has re-rendered with the new value.
	const uploadingTeamPhotoAtRef = useRef<number | null>(null);
	const [slugError, setSlugError] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);
	const [debouncedSlug, setDebouncedSlug] = useState("");
	const [activeSection, setActiveSection] = useState<SectionId>("mainSettings");

	// Refs
	const bannerInputRef = useRef<HTMLInputElement>(null);
	const avatarInputRef = useRef<HTMLInputElement>(null);
	const galleryInputRef = useRef<HTMLInputElement>(null);
	const sectionRefs = useRef<Record<SectionId, HTMLElement | null>>({
		mainSettings: null,
		design: null,
		businessInfo: null,
		bio: null,
		imageGallery: null,
		services: null,
		pricing: null,
		faq: null,
		team: null,
	});
	// Baseline snapshot of last-saved server state, used for dirty detection.
	const [savedSnapshot, setSavedSnapshot] = useState<Snapshot | null>(null);

	// Stable per-section ref-callbacks. Constructed here (where sectionRefs is
	// owned) so consumers don't mutate a hook-returned ref. Setters write on
	// commit, not during render.
	const sectionRefSetters = useMemo(
		() =>
			Object.fromEntries(
				SECTION_LIST.map((section) => [
					section.id,
					(el: HTMLElement | null) => {
						sectionRefs.current[section.id] = el;
					},
				]),
			) as Record<SectionId, (el: HTMLElement | null) => void>,
		[],
	);

	// Reset the debounced value immediately when the slug is too short.
	if (slug.length < 3 && debouncedSlug !== "") {
		setDebouncedSlug("");
	}

	// Slug debounce
	useEffect(() => {
		if (slug.length < 3) return;
		const timer = setTimeout(() => setDebouncedSlug(slug), 300);
		return () => clearTimeout(timer);
	}, [slug]);

	const isSlugAvailable = useQuery(
		api.communityPages.checkSlugAvailable,
		debouncedSlug.length >= 3 ? { slug: debouncedSlug } : "skip",
	);

	// Redirect if no community page
	useEffect(() => {
		if (communityPage === null) {
			router.replace("/community");
		}
	}, [communityPage, router]);

	const [prevCommunityPage, setPrevCommunityPage] = useState(communityPage);

	// Hydrates every form atom (and the baseline snapshot) from a server doc.
	// Used by the render-phase sync below and by Discard, which is just
	// "hydrate again from the doc we already have".
	const hydrateFromDoc = (doc: NonNullable<typeof communityPage>) => {
		const draftBio =
			(doc.draftBioContent as JSONContent | undefined) ??
			(doc.draftContent as JSONContent | undefined);
		const nextServiceTags = doc.draftServiceTags ?? [];
		const mapDraftTier = (tier: {
			name: string;
			price: string;
			description?: string;
			features?: string[];
			highlighted?: boolean;
		}): PricingTier => ({
			name: tier.name,
			price: tier.price,
			description: tier.description ?? "",
			features: tier.features ?? [],
			highlighted: tier.highlighted ?? false,
		});

		setPageTitle(doc.pageTitle || "");
		setTagline(doc.draftTagline || "");
		setSlug(doc.slug);
		setMetaDescription(doc.metaDescription || "");
		setIsPublic(doc.isPublic);
		setBioContent(draftBio);
		setServicesContent(doc.draftServicesContent as JSONContent | undefined);
		setDraftServiceTags(nextServiceTags);
		setPricingMode(
			(doc.pricingModeDraft as PricingMode | undefined) ?? "richText",
		);
		setPricingContent(doc.draftPricingContent as JSONContent | undefined);
		setPricingTiers((doc.draftPricingTiers ?? []).map(mapDraftTier));
		setBannerStorageId(doc.bannerStorageId || null);
		setAvatarStorageId(doc.avatarStorageId || null);
		setGalleryItems(
			(doc.galleryItemsDraft ?? [])
				.slice()
				.sort((a, b) => a.sortOrder - b.sortOrder)
				.map((item) => ({
					storageId: item.storageId,
					sortOrder: item.sortOrder,
					url: null,
				})),
		);

		setFaqItems(
			(doc.draftFaqItems ?? []).map((item) => ({
				question: item.question,
				answer: item.answer,
			})),
		);
		setTeamMembers(
			(doc.draftTeamMembers ?? []).map((member) => ({
				name: member.name,
				role: member.role ?? "",
				bio: member.bio ?? "",
				photoStorageId: member.photoStorageId,
				photoUrl: null,
			})),
		);

		// Business info sync
		const ownerInfo = doc.draftOwnerInfo as
			| { name?: string; title?: string }
			| undefined;
		setOwnerName(ownerInfo?.name || "");
		setOwnerTitle(ownerInfo?.title || "");

		const creds = doc.draftCredentials as
			| {
					isLicensed?: boolean;
					isBonded?: boolean;
					isInsured?: boolean;
					yearEstablished?: number;
					licenseNumber?: string;
					certifications?: string[];
			  }
			| undefined;
		setIsLicensed(creds?.isLicensed || false);
		setIsBonded(creds?.isBonded || false);
		setIsInsured(creds?.isInsured || false);
		setYearEstablished(creds?.yearEstablished);
		setLicenseNumber(creds?.licenseNumber || "");
		setCertifications(creds?.certifications || []);

		const hours = doc.draftBusinessHours as
			| { byAppointmentOnly: boolean; schedule?: DaySchedule[] }
			| undefined;
		setByAppointmentOnly(hours?.byAppointmentOnly || false);
		setBusinessSchedule(hours?.schedule || DEFAULT_SCHEDULE);

		const links = doc.draftSocialLinks as SocialLinks | undefined;
		setSocialLinks(links || EMPTY_SOCIAL_LINKS);

		// Legacy rows still hold the Phase 8 theme names; resolve rather than trust,
		// so the next save writes a real layout back.
		const serverLayout = resolvePageLayout(doc.draftTheme);
		setLayout(serverLayout);
		const serverColorMode = resolveColorMode(doc.draftColorMode);
		setColorMode(serverColorMode);
		const serverAccent = normalizeAccent(doc.draftAccent as string | undefined);
		setAccent(serverAccent);

		// Normalized on the way in, so a config written before a section existed
		// still hydrates a complete list.
		const serverSectionConfig = resolveSectionConfig(doc.draftSectionConfig);
		setSectionConfig(serverSectionConfig);

		setSavedSnapshot(
			createSnapshot({
				pageTitle: doc.pageTitle || "",
				tagline: doc.draftTagline || "",
				slug: doc.slug,
				metaDescription: doc.metaDescription || "",
				isPublic: doc.isPublic,
				bannerStorageId: doc.bannerStorageId || null,
				avatarStorageId: doc.avatarStorageId || null,
				bioContent: draftBio,
				servicesContent: doc.draftServicesContent as JSONContent | undefined,
				draftServiceTags: nextServiceTags,
				pricingMode:
					(doc.pricingModeDraft as PricingMode | undefined) ?? "richText",
				pricingContent: doc.draftPricingContent as JSONContent | undefined,
				pricingTiers: (doc.draftPricingTiers ?? []).map(mapDraftTier),
				galleryItems: (doc.galleryItemsDraft ?? [])
					.slice()
					.sort((a, b) => a.sortOrder - b.sortOrder)
					.map((item) => ({
						storageId: item.storageId,
						sortOrder: item.sortOrder,
					})),
				ownerName: ownerInfo?.name || "",
				ownerTitle: ownerInfo?.title || "",
				isLicensed: creds?.isLicensed || false,
				isBonded: creds?.isBonded || false,
				isInsured: creds?.isInsured || false,
				yearEstablished: creds?.yearEstablished,
				licenseNumber: creds?.licenseNumber || "",
				certifications: creds?.certifications || [],
				byAppointmentOnly: hours?.byAppointmentOnly || false,
				businessSchedule: hours?.schedule || DEFAULT_SCHEDULE,
				socialLinks: links || EMPTY_SOCIAL_LINKS,
				layout: serverLayout,
				colorMode: serverColorMode,
				accent: serverAccent,
				sectionConfig: serverSectionConfig,
				faqItems: (doc.draftFaqItems ?? []).map((item) => ({
					question: item.question,
					answer: item.answer,
				})),
				teamMembers: (doc.draftTeamMembers ?? []).map((member) => ({
					name: member.name,
					role: member.role ?? "",
					bio: member.bio ?? "",
					photoStorageId: member.photoStorageId,
				})),
			}),
		);
	};

	// Sync server data to local state whenever the server doc changes.
	// Runs during render via the prev-value pattern instead of an effect.
	if (communityPage && communityPage !== prevCommunityPage) {
		setPrevCommunityPage(communityPage);
		hydrateFromDoc(communityPage);
	}

	// Image URL queries
	const bannerUrlQuery = useQuery(
		api.communityPages.getImageUrl,
		bannerStorageId ? { storageId: bannerStorageId } : "skip",
	);
	const avatarUrlQuery = useQuery(
		api.communityPages.getImageUrl,
		avatarStorageId ? { storageId: avatarStorageId } : "skip",
	);
	const galleryUrlsQuery = useQuery(
		api.communityPages.getImageUrls,
		galleryItems.length > 0
			? { storageIds: galleryItems.map((item) => item.storageId) }
			: "skip",
	);

	// Adopt resolved banner URL when the query produces a value (keeps the
	// previous URL during reloads instead of flashing empty).
	if (bannerUrlQuery && bannerUrl !== bannerUrlQuery) {
		setBannerUrl(bannerUrlQuery);
	}

	// Adopt resolved avatar URL, falling back to the org logo when none is set.
	const resolvedAvatarUrl = avatarUrlQuery
		? avatarUrlQuery
		: !avatarStorageId && organization?.logoUrl
			? organization.logoUrl
			: null;
	if (resolvedAvatarUrl !== null && avatarUrl !== resolvedAvatarUrl) {
		setAvatarUrl(resolvedAvatarUrl);
	}

	// Merge resolved gallery URLs into items as they arrive. Build the lookup map
	// only when the query result changes, not on every render.
	const galleryUrlMap = useMemo(
		() =>
			new Map(
				(galleryUrlsQuery ?? []).map((item) => [
					String(item.storageId),
					item.url,
				]),
			),
		[galleryUrlsQuery],
	);
	if (galleryUrlsQuery) {
		const urlMap = galleryUrlMap;
		const needsUpdate = galleryItems.some((item) => {
			const url = urlMap.get(String(item.storageId));
			return url !== undefined && item.url !== url;
		});
		if (needsUpdate) {
			setGalleryItems((prev) =>
				prev.map((item) => {
					const url = urlMap.get(String(item.storageId));
					return url !== undefined && item.url !== url
						? { ...item, url }
						: item;
				}),
			);
		}
	}

	// Team photos resolve through the same query as the gallery; the ids are
	// collected here so a page with no team never issues a second request.
	const teamPhotoIds = useMemo(
		() =>
			teamMembers
				.map((member) => member.photoStorageId)
				.filter((id): id is Id<"_storage"> => !!id),
		[teamMembers],
	);
	const teamPhotoUrlsQuery = useQuery(
		api.communityPages.getImageUrls,
		teamPhotoIds.length > 0 ? { storageIds: teamPhotoIds } : "skip",
	);
	const teamPhotoUrlMap = useMemo(
		() =>
			new Map(
				(teamPhotoUrlsQuery ?? []).map((item) => [
					String(item.storageId),
					item.url,
				]),
			),
		[teamPhotoUrlsQuery],
	);
	if (teamPhotoUrlsQuery) {
		const needsUpdate = teamMembers.some((member) => {
			if (!member.photoStorageId) return false;
			const url = teamPhotoUrlMap.get(String(member.photoStorageId));
			return url !== undefined && member.photoUrl !== url;
		});
		if (needsUpdate) {
			setTeamMembers((prev) =>
				prev.map((member) => {
					if (!member.photoStorageId) return member;
					const url = teamPhotoUrlMap.get(String(member.photoStorageId));
					return url !== undefined && member.photoUrl !== url
						? { ...member, photoUrl: url }
						: member;
				}),
			);
		}
	}

	// Validation
	const validateSlug = useCallback((value: string) => {
		if (!/^[a-z0-9-]*$/.test(value)) {
			setSlugError("Only lowercase letters, numbers, and hyphens allowed");
			return false;
		}
		if (value.length < 3) {
			setSlugError("Slug must be at least 3 characters");
			return false;
		}
		if (value.length > 50) {
			setSlugError("Slug must be 50 characters or less");
			return false;
		}
		setSlugError(null);
		return true;
	}, []);

	const handleSlugChange = (e: React.ChangeEvent<HTMLInputElement>) => {
		const value = e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "");
		setSlug(value);
		validateSlug(value);
	};

	// Image upload
	const uploadImage = useCallback(
		async (file: File, type: "banner" | "avatar" | "gallery") => {
			const maxSize =
				type === "banner"
					? MAX_BANNER_SIZE
					: type === "avatar"
						? MAX_AVATAR_SIZE
						: MAX_GALLERY_IMAGE_SIZE;
			if (file.size > maxSize) {
				toast.error(
					"File too large",
					`Maximum size is ${maxSize / 1024 / 1024}MB`,
				);
				return;
			}
			if (!file.type.startsWith("image/")) {
				toast.error("Invalid file type", "Please upload an image file");
				return;
			}
			if (type === "gallery" && galleryItems.length >= MAX_GALLERY_IMAGES) {
				toast.error(
					"Gallery full",
					`You can upload up to ${MAX_GALLERY_IMAGES} images`,
				);
				return;
			}

			if (type === "banner") setIsUploadingBanner(true);
			if (type === "avatar") setIsUploadingAvatar(true);
			if (type === "gallery") setIsUploadingGallery(true);

			const loadingTitle =
				type === "banner"
					? "Uploading banner…"
					: type === "avatar"
						? "Uploading avatar…"
						: "Uploading gallery image…";
			const loadingToastId = toast.loading(loadingTitle);

			try {
				const uploadUrl = await generateUploadUrl();
				const response = await fetch(uploadUrl, {
					method: "POST",
					headers: { "Content-Type": file.type },
					body: file,
				});
				if (!response.ok) throw new Error("Upload failed");
				const { storageId } = await response.json();

				if (type === "banner") {
					setBannerStorageId(storageId);
				} else if (type === "avatar") {
					setAvatarStorageId(storageId);
				} else {
					setGalleryItems((prev) => [
						...prev,
						{
							storageId,
							sortOrder: prev.length,
							url: null,
						},
					]);
				}

				toast.removeToast(loadingToastId);
				toast.success("Image uploaded", "Don't forget to save your changes");
			} catch {
				toast.removeToast(loadingToastId);
				toast.error("Upload failed", "Please try again");
			} finally {
				if (type === "banner") setIsUploadingBanner(false);
				if (type === "avatar") setIsUploadingAvatar(false);
				if (type === "gallery") setIsUploadingGallery(false);
			}
		},
		[galleryItems.length, generateUploadUrl, toast],
	);

	/**
	 * Team photos upload one row at a time, so they take their own path rather
	 * than a fourth branch through `uploadImage` — the caller is a specific
	 * member, not a section.
	 */
	const uploadTeamPhoto = useCallback(
		async (file: File, index: number) => {
			// One at a time. `index` is captured for the whole upload, and removing
			// a row shifts every index after it — so a second upload starting while
			// the first is in flight could land its photo on the wrong person once
			// the first one's `finally` re-enables the remove buttons.
			if (uploadingTeamPhotoAtRef.current !== null) return;
			if (file.size > MAX_AVATAR_SIZE) {
				toast.error(
					"File too large",
					`Maximum size is ${MAX_AVATAR_SIZE / 1024 / 1024}MB`,
				);
				return;
			}
			if (!file.type.startsWith("image/")) {
				toast.error("Invalid file type", "Please upload an image file");
				return;
			}

			uploadingTeamPhotoAtRef.current = index;
			setUploadingTeamPhotoAt(index);
			const loadingToastId = toast.loading("Uploading photo…");
			try {
				const uploadUrl = await generateUploadUrl();
				const response = await fetch(uploadUrl, {
					method: "POST",
					headers: { "Content-Type": file.type },
					body: file,
				});
				if (!response.ok) throw new Error("Upload failed");
				const { storageId } = await response.json();

				setTeamMembers((prev) =>
					prev.map((member, memberIndex) =>
						memberIndex === index
							? { ...member, photoStorageId: storageId, photoUrl: null }
							: member,
					),
				);
				toast.removeToast(loadingToastId);
				toast.success("Photo uploaded", "Don't forget to save your changes");
			} catch {
				toast.removeToast(loadingToastId);
				toast.error("Upload failed", "Please try again");
			} finally {
				uploadingTeamPhotoAtRef.current = null;
				setUploadingTeamPhotoAt(null);
			}
		},
		[generateUploadUrl, toast],
	);

	// Snapshot comparison
	const currentSnapshot = useMemo(
		() =>
			createSnapshot({
				pageTitle,
				tagline,
				slug,
				metaDescription,
				isPublic,
				bannerStorageId,
				avatarStorageId,
				bioContent,
				servicesContent,
				draftServiceTags,
				pricingMode,
				pricingContent,
				pricingTiers,
				galleryItems,
				ownerName,
				ownerTitle,
				isLicensed,
				isBonded,
				isInsured,
				yearEstablished,
				licenseNumber,
				certifications,
				byAppointmentOnly,
				businessSchedule,
				socialLinks,
				layout,
				colorMode,
				accent,
				sectionConfig,
				faqItems,
				teamMembers,
			}),
		[
			pageTitle,
			tagline,
			slug,
			metaDescription,
			isPublic,
			bannerStorageId,
			avatarStorageId,
			bioContent,
			servicesContent,
			draftServiceTags,
			pricingMode,
			pricingContent,
			pricingTiers,
			galleryItems,
			ownerName,
			ownerTitle,
			isLicensed,
			isBonded,
			isInsured,
			yearEstablished,
			licenseNumber,
			certifications,
			byAppointmentOnly,
			businessSchedule,
			socialLinks,
			layout,
			colorMode,
			accent,
			sectionConfig,
			faqItems,
			teamMembers,
		],
	);

	const dirtyBySection = useMemo(() => {
		const saved = savedSnapshot;
		if (!saved) {
			return {
				mainSettings: false,
				design: false,
				businessInfo: false,
				faq: false,
				team: false,
				bio: false,
				imageGallery: false,
				services: false,
				pricing: false,
			};
		}
		return {
			mainSettings: saved.mainSettings !== currentSnapshot.mainSettings,
			design: saved.design !== currentSnapshot.design,
			businessInfo: saved.businessInfo !== currentSnapshot.businessInfo,
			bio: saved.bio !== currentSnapshot.bio,
			imageGallery: saved.imageGallery !== currentSnapshot.imageGallery,
			services: saved.services !== currentSnapshot.services,
			pricing: saved.pricing !== currentSnapshot.pricing,
			faq: saved.faq !== currentSnapshot.faq,
			team: saved.team !== currentSnapshot.team,
		};
	}, [currentSnapshot, savedSnapshot]);

	const hasUnsavedChanges = useMemo(
		() => Object.values(dirtyBySection).some(Boolean),
		[dirtyBySection],
	);

	// Slug availability still debouncing or query in flight — treat as
	// unresolved so save/publish can't race a taken slug.
	const isCheckingSlug =
		slug.length >= 3 &&
		(debouncedSlug !== slug || isSlugAvailable === undefined);

	// What each public section currently holds. A switched-on but empty section
	// still does not render, so the row has to say so where the switch is.
	const sectionStatus = useMemo<
		Record<CommunitySectionId, { filled: boolean; detail: string }>
	>(() => {
		const servicesFilled = hasRichTextContent(servicesContent);
		const pricingFilled =
			pricingMode === "structured"
				? pricingTiers.length > 0
				: hasRichTextContent(pricingContent);
		return {
			bio: {
				filled: hasRichTextContent(bioContent),
				detail: hasRichTextContent(bioContent)
					? "Written"
					: "Nothing written yet",
			},
			services: {
				filled: servicesFilled,
				detail: servicesFilled
					? draftServiceTags.length > 0
						? `Written, ${draftServiceTags.length} service tags`
						: "Written"
					: "Nothing written yet",
			},
			pricing: {
				filled: pricingFilled,
				detail:
					pricingMode === "structured"
						? pricingTiers.length === 1
							? "1 tier"
							: `${pricingTiers.length} tiers`
						: pricingFilled
							? "Written"
							: "Nothing written yet",
			},
			gallery: {
				filled: galleryItems.length > 0,
				detail: `${galleryItems.length} of 5 photos`,
			},
			faq: {
				filled: faqItems.length > 0,
				detail:
					faqItems.length === 0
						? "No questions yet"
						: faqItems.length === 1
							? "1 question"
							: `${faqItems.length} questions`,
			},
			team: {
				filled: teamMembers.length > 0,
				detail:
					teamMembers.length === 0
						? "Nobody added yet"
						: teamMembers.length === 1
							? "1 person"
							: `${teamMembers.length} people`,
			},
		};
	}, [
		bioContent,
		servicesContent,
		draftServiceTags,
		pricingMode,
		pricingContent,
		pricingTiers,
		galleryItems,
		faqItems,
		teamMembers,
	]);

	// Rail completeness, one glance per editor section. The gallery reports a
	// count because "some photos" and "five photos" are different amounts of done.
	const sectionCompletion = useMemo<
		Record<SectionId, { done: boolean; count?: string }>
	>(
		() => ({
			mainSettings: { done: !!pageTitle.trim() && slug.length >= 3 },
			design: { done: true },
			businessInfo: {
				done:
					!!ownerName ||
					!!ownerTitle ||
					isLicensed ||
					isBonded ||
					isInsured ||
					!!yearEstablished ||
					certifications.length > 0 ||
					byAppointmentOnly,
			},
			bio: { done: sectionStatus.bio.filled },
			imageGallery: {
				done: galleryItems.length > 0,
				count: `${galleryItems.length}/5`,
			},
			services: { done: sectionStatus.services.filled },
			pricing: { done: sectionStatus.pricing.filled },
			faq: { done: sectionStatus.faq.filled },
			team: { done: sectionStatus.team.filled },
		}),
		[
			pageTitle,
			slug,
			ownerName,
			ownerTitle,
			isLicensed,
			isBonded,
			isInsured,
			yearEstablished,
			certifications,
			byAppointmentOnly,
			sectionStatus,
			galleryItems,
		],
	);

	const hasPublishableContent = useMemo(
		() =>
			!!tagline.trim() ||
			!!bioContent ||
			!!servicesContent ||
			draftServiceTags.length > 0 ||
			!!pricingContent ||
			pricingTiers.length > 0 ||
			galleryItems.length > 0 ||
			faqItems.length > 0 ||
			teamMembers.length > 0 ||
			!!ownerName ||
			!!ownerTitle ||
			isLicensed ||
			isBonded ||
			isInsured ||
			!!yearEstablished ||
			!!licenseNumber ||
			certifications.length > 0 ||
			byAppointmentOnly ||
			Object.values(socialLinks).some(Boolean),
		[
			tagline,
			bioContent,
			servicesContent,
			draftServiceTags.length,
			pricingContent,
			pricingTiers.length,
			galleryItems.length,
			faqItems.length,
			teamMembers.length,
			ownerName,
			ownerTitle,
			isLicensed,
			isBonded,
			isInsured,
			yearEstablished,
			licenseNumber,
			certifications.length,
			byAppointmentOnly,
			socialLinks,
		],
	);

	const hasInvalidSocialUrls = useMemo(
		() =>
			Object.values(socialLinks).some((url) => !!url && !isValidSocialUrl(url)),
		[socialLinks],
	);

	// Actions. Save reports success so the leave-guard's "Save and leave" can
	// hold the navigation when validation or the mutation fails.
	const handleSave = async (): Promise<boolean> => {
		if (!validateSlug(slug)) return false;
		if (hasInvalidSocialUrls) return false;

		setIsSaving(true);
		try {
			await upsert({
				slug,
				isPublic,
				pageTitle: pageTitle || undefined,
				// Sent unconditionally — the mutation clears the stored value on
				// empty, so wiping the field sticks.
				draftTagline: tagline,
				metaDescription: metaDescription || undefined,
				draftContent: bioContent,
				draftBioContent: bioContent,
				draftServicesContent: servicesContent,
				draftServiceTags: normalizeServiceTags(draftServiceTags),
				pricingModeDraft: pricingMode,
				draftPricingContent: pricingContent,
				draftPricingTiers: pricingTiers.map(mapTierForSave),
				galleryItemsDraft: galleryItems.map((item, index) => ({
					storageId: item.storageId,
					sortOrder: index,
				})),
				bannerStorageId: bannerStorageId || undefined,
				avatarStorageId: avatarStorageId || undefined,
				draftOwnerInfo:
					ownerName || ownerTitle
						? {
								name: ownerName || undefined,
								title: ownerTitle || undefined,
							}
						: undefined,
				draftCredentials:
					isLicensed ||
					isBonded ||
					isInsured ||
					yearEstablished ||
					licenseNumber ||
					certifications.length > 0
						? {
								isLicensed: isLicensed || undefined,
								isBonded: isBonded || undefined,
								isInsured: isInsured || undefined,
								yearEstablished: yearEstablished || undefined,
								licenseNumber: licenseNumber || undefined,
								certifications:
									certifications.length > 0 ? certifications : undefined,
							}
						: undefined,
				draftBusinessHours: {
					byAppointmentOnly,
					schedule: byAppointmentOnly ? undefined : businessSchedule,
				},
				draftSocialLinks: Object.values(socialLinks).some(Boolean)
					? socialLinks
					: undefined,
				draftTheme: layout,
				draftColorMode: colorMode,
				draftAccent: accent,
				draftSectionConfig: sectionConfig,
				draftFaqItems: cleanFaqItems(faqItems),
				draftTeamMembers: cleanTeamMembers(teamMembers),
			});

			if (isPublic) {
				await publishMutation();
			}

			setSavedSnapshot(currentSnapshot);
			toast.success(
				isPublic ? "Changes published" : "Draft saved",
				isPublic
					? "Your live page has been updated"
					: "Your changes have been saved",
			);
			return true;
		} catch (error) {
			toast.error("Save failed", convexErrorMessage(error, "Please try again"));
			return false;
		} finally {
			setIsSaving(false);
		}
	};

	const handlePublish = async () => {
		if (!validateSlug(slug)) return;
		if (hasInvalidSocialUrls) return;

		setIsPublishing(true);
		try {
			await upsert({
				slug,
				isPublic: true,
				pageTitle: pageTitle || undefined,
				draftTagline: tagline,
				metaDescription: metaDescription || undefined,
				draftContent: bioContent,
				draftBioContent: bioContent,
				draftServicesContent: servicesContent,
				draftServiceTags: normalizeServiceTags(draftServiceTags),
				pricingModeDraft: pricingMode,
				draftPricingContent: pricingContent,
				draftPricingTiers: pricingTiers.map(mapTierForSave),
				galleryItemsDraft: galleryItems.map((item, index) => ({
					storageId: item.storageId,
					sortOrder: index,
				})),
				bannerStorageId: bannerStorageId || undefined,
				avatarStorageId: avatarStorageId || undefined,
				draftOwnerInfo:
					ownerName || ownerTitle
						? {
								name: ownerName || undefined,
								title: ownerTitle || undefined,
							}
						: undefined,
				draftCredentials:
					isLicensed ||
					isBonded ||
					isInsured ||
					yearEstablished ||
					licenseNumber ||
					certifications.length > 0
						? {
								isLicensed: isLicensed || undefined,
								isBonded: isBonded || undefined,
								isInsured: isInsured || undefined,
								yearEstablished: yearEstablished || undefined,
								licenseNumber: licenseNumber || undefined,
								certifications:
									certifications.length > 0 ? certifications : undefined,
							}
						: undefined,
				draftBusinessHours: {
					byAppointmentOnly,
					schedule: byAppointmentOnly ? undefined : businessSchedule,
				},
				draftSocialLinks: Object.values(socialLinks).some(Boolean)
					? socialLinks
					: undefined,
				draftTheme: layout,
				draftColorMode: colorMode,
				draftAccent: accent,
				draftSectionConfig: sectionConfig,
				draftFaqItems: cleanFaqItems(faqItems),
				draftTeamMembers: cleanTeamMembers(teamMembers),
			});

			await publishMutation();
			setIsPublic(true);
			setSavedSnapshot(
				createSnapshot({
					pageTitle,
					tagline,
					slug,
					metaDescription,
					isPublic: true,
					bannerStorageId,
					avatarStorageId,
					bioContent,
					servicesContent,
					draftServiceTags,
					pricingMode,
					pricingContent,
					pricingTiers,
					galleryItems,
					ownerName,
					ownerTitle,
					isLicensed,
					isBonded,
					isInsured,
					yearEstablished,
					licenseNumber,
					certifications,
					byAppointmentOnly,
					businessSchedule,
					socialLinks,
					layout,
					colorMode,
					accent,
					sectionConfig,
					faqItems,
					teamMembers,
				}),
			);
			toast.success("Published!", "Your community page is now live and public");
		} catch (error) {
			toast.error(
				"Publish failed",
				convexErrorMessage(error, "Please try again"),
			);
		} finally {
			setIsPublishing(false);
		}
	};

	const handleMakePrivate = async () => {
		try {
			await upsert({ isPublic: false });
			setIsPublic(false);
			setSavedSnapshot(
				createSnapshot({
					pageTitle,
					tagline,
					slug,
					metaDescription,
					isPublic: false,
					bannerStorageId,
					avatarStorageId,
					bioContent,
					servicesContent,
					draftServiceTags,
					pricingMode,
					pricingContent,
					pricingTiers,
					galleryItems,
					ownerName,
					ownerTitle,
					isLicensed,
					isBonded,
					isInsured,
					yearEstablished,
					licenseNumber,
					certifications,
					byAppointmentOnly,
					businessSchedule,
					socialLinks,
					layout,
					colorMode,
					accent,
					sectionConfig,
					faqItems,
					teamMembers,
				}),
			);
			toast.success("Page is now private", "Only you can see your page");
		} catch {
			toast.error("Failed to update visibility");
		}
	};

	// Discard = hydrate again from the doc we already have. The URL resets are
	// only needed here: an unsaved upload leaves a resolved URL behind that the
	// id reset alone would keep showing. They repopulate from the queries (or
	// the org-logo fallback) on the next render.
	const handleDiscard = () => {
		if (!communityPage) return;
		hydrateFromDoc(communityPage);
		setBannerUrl(null);
		setAvatarUrl(null);
		setSlugError(null);
	};

	const handleCopyUrl = async () => {
		const url = `${window.location.origin}/communities/${slug}`;
		if (!(await copyToClipboard(url))) {
			toast.error("Couldn't copy the URL", "Copy it from the address bar");
			return;
		}
		setCopied(true);
		setTimeout(() => setCopied(false), 2000);
		toast.success("URL copied", "Share this link with your audience");
	};

	const handleDeleteBanner = async () => {
		try {
			await deleteBanner();
			setBannerStorageId(null);
			setBannerUrl(null);
			toast.success("Banner removed");
		} catch {
			toast.error("Failed to remove banner");
		}
	};

	const handleDeleteAvatar = async () => {
		try {
			await deleteAvatar();
			setAvatarStorageId(null);
			setAvatarUrl(organization?.logoUrl || null);
			toast.success("Avatar removed", "Using organization logo");
		} catch {
			toast.error("Failed to remove avatar");
		}
	};

	// Stable upload handlers
	const handleBannerUpload = useCallback(
		(file: File) => uploadImage(file, "banner"),
		[uploadImage],
	);
	const handleAvatarUpload = useCallback(
		(file: File) => uploadImage(file, "avatar"),
		[uploadImage],
	);
	const handleGalleryUpload = useCallback(
		(file: File) => uploadImage(file, "gallery"),
		[uploadImage],
	);

	const removeGalleryItem = (storageId: Id<"_storage">) => {
		setGalleryItems((prev) =>
			prev
				.filter((item) => item.storageId !== storageId)
				.map((item, index) => ({ ...item, sortOrder: index })),
		);
	};

	const moveGalleryItem = (index: number, direction: -1 | 1) => {
		setGalleryItems((prev) => {
			const target = index + direction;
			if (target < 0 || target >= prev.length) return prev;
			const next = [...prev];
			const currentItem = next[index];
			next[index] = next[target];
			next[target] = currentItem;
			return next.map((item, i) => ({ ...item, sortOrder: i }));
		});
	};

	return {
		// Main settings slice
		mainSettings: {
			pageTitle,
			setPageTitle,
			tagline,
			setTagline,
			slug,
			setSlug,
			metaDescription,
			setMetaDescription,
			isPublic,
			setIsPublic,
			bannerStorageId,
			avatarStorageId,
			bannerUrl,
			avatarUrl,
			isUploadingBanner,
			isUploadingAvatar,
			handleBannerUpload,
			handleAvatarUpload,
			handleDeleteBanner,
			handleDeleteAvatar,
			handleSlugChange,
			slugError,
			debouncedSlug,
			isSlugAvailable,
			copied,
			handleCopyUrl,
			handleMakePrivate,
			communityPage,
			organization,
			bannerInputRef,
			avatarInputRef,
		},
		// Design slice
		design: {
			layout,
			setLayout,
			colorMode,
			setColorMode,
			accent,
			setAccent,
		},
		// Page sections slice — order + visibility of the public sections
		sections: {
			sectionConfig,
			setSectionConfig,
			sectionStatus,
		},
		// Business Info slice
		businessInfo: {
			ownerName,
			setOwnerName,
			ownerTitle,
			setOwnerTitle,
			isLicensed,
			setIsLicensed,
			isBonded,
			setIsBonded,
			isInsured,
			setIsInsured,
			yearEstablished,
			setYearEstablished,
			licenseNumber,
			setLicenseNumber,
			certifications,
			setCertifications,
			byAppointmentOnly,
			setByAppointmentOnly,
			businessSchedule,
			setBusinessSchedule,
			socialLinks,
			setSocialLinks,
		},
		// Bio slice
		bio: { bioContent, setBioContent },
		// Gallery slice
		gallery: {
			galleryItems,
			setGalleryItems,
			isUploadingGallery,
			handleGalleryUpload,
			removeGalleryItem,
			moveGalleryItem,
			galleryInputRef,
		},
		// Services slice
		services: {
			servicesContent,
			setServicesContent,
			draftServiceTags,
			setDraftServiceTags,
		},
		// FAQ slice
		faq: { faqItems, setFaqItems },
		// Team slice
		team: {
			teamMembers,
			setTeamMembers,
			uploadTeamPhoto,
			uploadingTeamPhotoAt,
		},
		// Pricing slice
		pricing: {
			pricingMode,
			setPricingMode,
			pricingContent,
			setPricingContent,
			pricingTiers,
			setPricingTiers,
		},
		// Actions (for header bar)
		actions: {
			handleSave,
			handlePublish,
			handleDiscard,
			isSaving,
			isPublishing,
			hasUnsavedChanges,
			hasPublishableContent,
			hasInvalidSocialUrls,
			slugError,
			isSlugAvailable,
			isCheckingSlug,
		},
		// Section navigation
		activeSection,
		setActiveSection,
		sectionRefs,
		sectionRefSetters,
		dirtyBySection,
		sectionCompletion,
		// Loading state
		isLoading: communityPage === undefined,
		isRedirecting: communityPage === null,
	};
}
