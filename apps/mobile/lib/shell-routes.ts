import type { RecordRef } from "@/lib/selection-context";

// Pure route→shell mapping for the iPad shell. Kept out of ipad-shell.tsx so it
// is unit-testable: mobile vitest is node-env with no RN renderer, so anything
// importing react-native can't be imported by a test.

/** Rail tabs + Profile (reached via the rail footer, highlights no nav row). */
export type ShellTab =
	"today" | "work" | "money" | "routes" | "activity" | "profile";

/**
 * Route → active rail tab. Every RECORD route resolves to Work, because records
 * are KINDS inside Work now rather than tabs of their own — so a deep link to a
 * quote highlights Work, not a tab that no longer exists. Money is the dashboard
 * root only; it never claims the quote/invoice detail routes.
 */
export function tabFromPathname(pathname: string): ShellTab {
	if (/^\/(work|clients|projects|quote|invoice)(\/|$)/.test(pathname)) {
		return "work";
	}
	if (/^\/money(\/|$)/.test(pathname)) return "money";
	if (/^\/activity(\/|$)/.test(pathname)) return "activity";
	if (/^\/routes(\/|$)/.test(pathname)) return "routes";
	if (/^\/profile(\/|$)/.test(pathname)) return "profile";
	return "today";
}

/** Route → detail ref. Null for anything that is not a single-record route. */
export function refFromPathname(pathname: string): RecordRef | null {
	let m: RegExpMatchArray | null;
	// "new" is a create route, not a record — it must not resolve to a ref or the
	// shell would try to open a client whose id is literally "new".
	if ((m = pathname.match(/^\/clients\/([^/]+)$/)) && m[1] !== "new") {
		return { kind: "client", id: m[1] };
	}
	if ((m = pathname.match(/^\/projects\/([^/]+)$/)) && m[1] !== "new") {
		return { kind: "project", id: m[1] };
	}
	if ((m = pathname.match(/^\/quote\/([^/]+)$/)) && m[1] !== "new") {
		return { kind: "quote", id: m[1] };
	}
	if ((m = pathname.match(/^\/invoice\/([^/]+)$/))) {
		return { kind: "invoice", id: m[1] };
	}
	return null;
}

/**
 * A full-screen stack route that is NOT a record detail: the shell renders
 * expo-router's <Slot /> full-width beside the rail so the pushed screen owns
 * its header. /tasks/form is deliberately absent — it presents as a
 * transparentModal, so the shell must stay mounted underneath it.
 */
export function isStackRoute(pathname: string): boolean {
	return /^\/(route-edit|business-details)(\/|$)/.test(pathname);
}

/**
 * Overlay/modal routes that map to no rail tab. On iPad these present as
 * transparentModal, which keeps the shell MOUNTED underneath, so usePathname()
 * reports the overlay route while the shell still renders. Syncing activeTab off
 * these would (a) jump the underlying tab to Today and (b) — because a
 * transparent modal leaves usePathname() resolving inconsistently between the
 * overlay and the underlying route across renders — fire setState every render,
 * crashing with "Maximum update depth exceeded".
 */
export function isOverlayRoute(pathname: string): boolean {
	if (
		/^\/(notifications|notification-preferences|sync-issues|sign-quote|assistant|org-switch|community-qr)(\/|$)/.test(
			pathname,
		)
	) {
		return true;
	}
	// Create sheets present as transparentModal like tasks/form; without this,
	// tab sync fires underneath the sheet ("/project/new" misses the plural
	// `projects` alternation → Today, "/quote/new" → Work).
	if (/^\/(client|project|quote)\/new(\/|$)/.test(pathname)) return true;
	return /^\/tasks\/(form|new)(\/|$)/.test(pathname);
}

const PAGE_TITLES: [RegExp, string][] = [
	[/^\/clients\/[^/]+$/, "Client"],
	[/^\/clients$/, "Clients"],
	[/^\/projects\/[^/]+$/, "Project"],
	[/^\/projects$/, "Projects"],
	[/^\/quote\/[^/]+$/, "Quote"],
	[/^\/invoice\/[^/]+$/, "Invoice"],
	[/^\/activity$/, "Activity"],
	[/^\/profile$/, "Profile"],
	[/^\/business-details$/, "Business details"],
	[/^\/route-edit$/, "Route"],
];

/** Breadcrumb title for a pushed screen inside the phone frame; null for tab roots. */
export function pageTitleFromPathname(pathname: string): string | null {
	return PAGE_TITLES.find(([re]) => re.test(pathname))?.[1] ?? null;
}
