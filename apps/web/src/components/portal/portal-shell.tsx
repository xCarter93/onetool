"use client";

import { useConvex } from "convex/react";
import { FileText, Home, LogOut, ReceiptText } from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTransition } from "react";
import { BrandHeader } from "./brand-header";
import { MobileTabBar } from "./mobile-tab-bar";
import {
	PortalThemeIconButton,
	PortalThemeSwitcher,
} from "./portal-theme-switcher";
import { PoweredByOneTool } from "./powered-by-onetool";

const NAV_ITEMS = [
	{ key: "home", label: "Home", icon: Home, segment: "" },
	{ key: "quotes", label: "Quotes", icon: FileText, segment: "quotes" },
	{
		key: "invoices",
		label: "Invoices",
		icon: ReceiptText,
		segment: "invoices",
	},
] as const;

export function PortalShell({
	clientPortalId,
	logoUrl,
	businessName,
	logoInvertInDarkMode,
	showPoweredByBadge = true,
	children,
}: {
	clientPortalId: string;
	logoUrl: string | null;
	businessName: string;
	logoInvertInDarkMode?: boolean;
	/** Free-plan portals carry the badge; defaults on so stale data never drops it. */
	showPoweredByBadge?: boolean;
	children: React.ReactNode;
}) {
	const pathname = usePathname();
	const convex = useConvex();
	const [pending, startTransition] = useTransition();

	// Gap 4 (Plan 14-08): suppress MobileTabBar on /portal/c/{id}/quotes/{quoteId}
	// because the docked ApprovalBottomSheet (z-40) owns the bottom edge there.
	// The sticky header on the detail page provides a "Back" link, so primary
	// navigation is still reachable. List/invoices routes keep the tab bar.
	// Same rule applies to /portal/c/{id}/invoices/{invoiceId}.
	const isQuoteDetail = !!pathname?.match(
		/^\/portal\/c\/[^/]+\/quotes\/[^/]+\/?$/,
	);
	const isInvoiceDetail = !!pathname?.match(
		/^\/portal\/c\/[^/]+\/invoices\/[^/]+\/?$/,
	);
	const suppressTabBar = isQuoteDetail || isInvoiceDetail;

	function handleSignOut() {
		// Synchronously tear down the Convex client first: close() clears every
		// query listener before the revoke below deletes the portalSessions row.
		// Otherwise the row delete reactively re-runs live subscriptions (e.g.
		// invoices.get), which throw UNAUTHENTICATED and flash the error boundary
		// before navigation. Hard navigation alone can't win this race — it's
		// async, so the socket stays live until the new document commits.
		void convex.close();
		startTransition(() => {
			// keepalive lets the revoke survive the hard navigation below.
			void fetch("/api/portal/logout", {
				method: "POST",
				credentials: "same-origin",
				keepalive: true,
			}).catch(() => {});
			window.location.assign(`/portal/c/${clientPortalId}/signed-out`);
		});
	}

	return (
		<div className="min-h-screen flex flex-col bg-background md:flex-row">
			<a
				href="#portal-main"
				className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:bg-card focus:px-3 focus:py-2 focus:rounded-md"
			>
				Skip to main content
			</a>

			{/* Desktop sidebar (>=768px) */}
			<aside
				data-portal-sidebar
				className="hidden md:flex md:w-[280px] md:flex-col border-r border-border bg-card"
				aria-label="Portal navigation"
			>
				<div className="px-3 pt-4 pb-3 border-b border-border">
					<PortalThemeSwitcher />
				</div>
				<div className="px-5 pt-5 pb-5">
					<BrandHeader
						logoUrl={logoUrl}
						businessName={businessName}
						logoInvertInDarkMode={logoInvertInDarkMode}
						showEyebrow
					/>
				</div>
				<nav className="flex-1 px-3 py-1 flex flex-col gap-1">
					{NAV_ITEMS.map(({ key, label, icon: Icon, segment }) => {
						const base = `/portal/c/${clientPortalId}`;
						const href = (segment ? `${base}/${segment}` : base) as Route;
						const active = segment
							? pathname?.startsWith(href)
							: pathname === base || pathname === `${base}/`;
						return (
							<Link
								key={key}
								href={href}
								className={`relative flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm transition-colors ${
									active
										? "bg-accent text-accent-foreground font-semibold"
										: "text-muted-foreground font-medium hover:bg-muted hover:text-foreground"
								}`}
								aria-current={active ? "page" : undefined}
							>
								{active && (
									<span
										aria-hidden="true"
										className="absolute left-0 top-1.5 bottom-1.5 w-[2px] rounded-full bg-primary"
									/>
								)}
								<Icon
									className={`h-[18px] w-[18px] ${active ? "" : "opacity-80"}`}
									aria-hidden="true"
								/>
								{label}
							</Link>
						);
					})}
				</nav>
				<div className="px-3 pb-3 pt-2">
					<button
						type="button"
						onClick={handleSignOut}
						disabled={pending}
						className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50 transition-colors"
					>
						<LogOut
							className="h-[18px] w-[18px] opacity-80"
							aria-hidden="true"
						/>
						Sign out
					</button>
				</div>
				{showPoweredByBadge && (
					<div className="px-5 py-4 border-t border-border">
						<PoweredByOneTool size="compact" />
					</div>
				)}
			</aside>

			{/* Mobile brand header (<768px) */}
			<header className="md:hidden sticky top-0 z-30 bg-card border-b border-border h-14 px-4 flex items-center justify-between">
				<BrandHeader
					logoUrl={logoUrl}
					businessName={businessName}
					logoInvertInDarkMode={logoInvertInDarkMode}
				/>
				<PortalThemeIconButton />
			</header>

			<main
				id="portal-main"
				className={`flex-1 px-6 py-6 md:px-9 md:py-6 md:pb-6 ${
					showPoweredByBadge ? "pb-6" : "pb-20"
				}`}
			>
				{children}
			</main>

			{/* Mobile badge (<768px) — carries main's pb-20 clearance for the tab bar. */}
			{showPoweredByBadge && (
				<footer className="md:hidden border-t border-border px-6 pt-4 pb-20">
					<PoweredByOneTool size="compact" />
				</footer>
			)}

			{/* Mobile tab bar (<768px) — suppressed on quote/invoice detail routes */}
			{!suppressTabBar && (
				<MobileTabBar
					clientPortalId={clientPortalId}
					onSignOut={handleSignOut}
					signOutPending={pending}
				/>
			)}
		</div>
	);
}
