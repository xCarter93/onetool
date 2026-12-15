"use client";

import { Check } from "lucide-react";
import { type CSSProperties, type ReactNode, useRef, useState } from "react";
import { useMediaQuery } from "@/hooks/use-media-query";
import { formatCurrency } from "@/lib/money";
import { BUSINESS_MONTHLY_USD, BUSINESS_YEARLY_USD } from "@/lib/plan-pricing";
import { cn } from "@/lib/utils";
import { Lede, Section, SectionHeading } from "../primitives";
import { useRevealOnce } from "../use-reveal-once";
import {
	CREW_SIZES,
	type CrewSize,
	cheapestRival,
	DEFAULT_CREW,
	FEATURE_ROWS,
	type FeatureCell,
	FOOTNOTE_SOURCES,
	quoteFor,
	RETRIEVED_LABEL,
	VENDORS,
	type Vendor,
	type VendorKey,
	vendor,
} from "./competitor-data";

const PEOPLE = { one: "person", other: "people" } as const;
const pluralRules = new Intl.PluralRules("en-US");
const people = (crew: number) =>
	pluralRules.select(crew) === "one" ? PEOPLE.one : PEOPLE.other;

const US = VENDORS.find((v) => v.isUs)!;
const RIVALS = VENDORS.filter((v) => !v.isUs);

const money = (n: number) => formatCurrency(n, { whole: true });

function Unpublished() {
	return <span className="text-xs text-(--ink-3)">Not published</span>;
}

// Plan order per vendor is the order plans first appear in its price list.
function tierRank(v: Vendor, planName: string): number {
	return [...new Set(v.plans.map((p) => p.name))].indexOf(planName);
}

/** A "needs tier X" cell counts as included when the plan quoted for this crew size is X or higher. */
function tierIncluded(v: Vendor, crew: CrewSize, cell: FeatureCell): boolean {
	if (cell.kind !== "tier") return false;
	const quote = quoteFor(v, crew);
	if (!quote) return false;
	const needed = tierRank(v, cell.label.replace(/ plan$/, ""));
	return needed >= 0 && tierRank(v, quote.planName) >= needed;
}

function FeatureValue({
	cell,
	v,
	crew,
	index,
}: {
	cell: FeatureCell;
	v: Vendor;
	crew: CrewSize;
	index: number;
}) {
	const isUs = v.isUs;
	if (cell.kind === "unpublished") return <Unpublished />;
	if (cell.kind === "soon") {
		return (
			<span className="inline-flex items-baseline gap-[7px] text-sm text-(--ink-3)">
				<span className="text-2xs font-semibold uppercase tracking-[0.08em] text-(--accent-ink)">
					Coming soon
				</span>
				{cell.label ? <span>{cell.label}</span> : null}
			</span>
		);
	}
	if (cell.kind === "tier" && !tierIncluded(v, crew, cell)) {
		return <span className="text-sm text-(--ink-3)">Needs {cell.label}</span>;
	}
	if (cell.kind === "text") {
		return <span className="text-sm text-(--ink-2)">{cell.label}</span>;
	}
	return (
		<span className="inline-flex items-start gap-[7px] text-sm text-(--ink-2)">
			<span
				aria-hidden="true"
				className={cn(
					"flex h-5 flex-none items-center",
					isUs ? "lp-check text-(--paid)" : "text-(--ink-3)",
				)}
				style={isUs ? ({ "--i": index } as CSSProperties) : undefined}
			>
				<Check strokeWidth={2.5} className="size-3.5" />
			</span>
			<span className="sr-only">Included.</span>
			{cell.kind === "included" && cell.label ? (
				<span>{cell.label}</span>
			) : null}
		</span>
	);
}

const SEGMENT_GROUP =
	"flex w-full overflow-hidden rounded-xl border border-(--rule-2) bg-(--sheet)";
// Draw focus inside the clipped control frame.
const SEGMENT =
	"min-h-[44px] flex-1 basis-0 cursor-pointer border-r border-(--rule) text-base transition-colors last:border-r-0 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-(--accent-ink)";
const SEGMENT_ON =
	"bg-(--accent-wash) font-semibold text-(--accent-ink) shadow-[inset_0_-2px_0_0_var(--accent)]";
const SEGMENT_OFF = "text-(--ink-2) hover:text-(--ink)";

function CrewStepper({
	crew,
	onChange,
}: {
	crew: CrewSize;
	onChange: (crew: CrewSize) => void;
}) {
	return (
		<div className="flex flex-wrap items-center gap-x-4 gap-y-3">
			<span
				id="compare-crew-label"
				className="text-sm font-medium text-(--ink-2)"
			>
				Your crew
			</span>
			<div
				role="group"
				aria-labelledby="compare-crew-label"
				className={cn(SEGMENT_GROUP, "max-w-[420px] sm:w-[380px]")}
			>
				{CREW_SIZES.map((size) => {
					const selected = size === crew;
					return (
						<button
							key={size}
							type="button"
							aria-pressed={selected}
							onClick={() => onChange(size)}
							className={cn(
								SEGMENT,
								"tabular-nums",
								selected ? SEGMENT_ON : SEGMENT_OFF,
							)}
						>
							{size}
							<span className="sr-only"> {people(size)}</span>
						</button>
					);
				})}
			</div>
		</div>
	);
}

function RivalPicker({
	rival,
	onChange,
}: {
	rival: Vendor;
	onChange: (key: VendorKey) => void;
}) {
	return (
		<div className="grid gap-2">
			<span
				id="compare-rival-label"
				className="text-sm font-medium text-(--ink-2)"
			>
				Compare with
			</span>
			<div
				role="group"
				aria-labelledby="compare-rival-label"
				className={SEGMENT_GROUP}
			>
				{RIVALS.map((v) => {
					const selected = v.key === rival.key;
					return (
						<button
							key={v.key}
							type="button"
							aria-pressed={selected}
							onClick={() => onChange(v.key)}
							className={cn(
								SEGMENT,
								"px-1 text-sm",
								selected ? SEGMENT_ON : SEGMENT_OFF,
							)}
						>
							{v.name}
						</button>
					);
				})}
			</div>
		</div>
	);
}

function SavingsLine({ crew, rival }: { crew: CrewSize; rival: Vendor }) {
	const quote = quoteFor(rival, crew);
	const forCrew = `for ${crew} ${people(crew)}`;
	let line: ReactNode;

	if (!quote) {
		line = `${rival.name} publishes no price ${forCrew}.`;
	} else {
		const monthlyDelta = quote.monthly - BUSINESS_MONTHLY_USD;
		const rivalPlan = `${rival.name} ${quote.planName}`;
		if (monthlyDelta > 0) {
			line = (
				<>
					Save{" "}
					<span className="tabular-nums text-(--paid)">
						{formatCurrency(monthlyDelta * 12, { whole: true })}
					</span>{" "}
					a year in subscription fees compared with {rivalPlan} {forCrew}.{" "}
					<span className="text-base font-normal text-(--ink-2)">
						Card payments carry {formatCurrency(1, { whole: true })} per
						transaction on top of your Stripe rate.
					</span>
				</>
			);
		} else if (monthlyDelta < 0) {
			line = (
				<>
					{rivalPlan} costs{" "}
					<span className="tabular-nums">
						{formatCurrency(-monthlyDelta, { whole: true })}
					</span>{" "}
					a month less {forCrew}.
				</>
			);
		} else {
			line = `OneTool and ${rivalPlan} cost the same ${forCrew}.`;
		}
	}

	return (
		<p
			role="status"
			className="max-w-[46rem] text-lg font-semibold leading-[1.35] tracking-[-0.015em] text-(--ink) sm:text-xl"
		>
			{line}
		</p>
	);
}

const ROW_LABEL =
	"border-b border-(--rule) px-3 py-[13px] text-left text-sm font-normal text-(--ink-2) md:px-5";

const US_COLUMN = "border-l border-l-(--rule-3) bg-(--accent-wash)";

function Cell({
	v,
	className,
	children,
}: {
	v: Vendor;
	className?: string;
	children: ReactNode;
}) {
	return (
		<td
			className={cn(
				"border-b border-(--rule) px-3 py-[13px] md:px-4",
				v.isUs && US_COLUMN,
				className,
			)}
		>
			{children}
		</td>
	);
}

const HEAD_CELL =
	"border-b border-(--rule) px-3 pb-3 pt-5 md:px-4 text-left align-bottom text-2xs font-semibold uppercase tracking-[0.08em] text-(--ink-3)";

function LedgerTable({ crew, vendors }: { crew: CrewSize; vendors: Vendor[] }) {
	const ref = useRef<HTMLDivElement>(null);
	useRevealOnce(ref);
	const labelWidth = vendors.length > 2 ? "28%" : "40%";
	const columnWidth = `${(100 - parseFloat(labelWidth)) / vendors.length}%`;

	return (
		<div ref={ref}>
			<table className="w-full table-fixed border-separate border-spacing-0">
				<caption className="sr-only">
					Published monthly price and included features for a crew of {crew}{" "}
					{people(crew)}: {vendors.map((v) => v.name).join(", ")}.
				</caption>
				<colgroup>
					<col style={{ width: labelWidth }} />
					{vendors.map((v) => (
						<col key={v.key} style={{ width: columnWidth }} />
					))}
				</colgroup>
				<thead>
					<tr>
						<th scope="col" className={cn(HEAD_CELL, "md:px-5")}>
							Published rates
						</th>
						{vendors.map((v) => (
							<th
								key={v.key}
								scope="col"
								className={cn(HEAD_CELL, v.isUs && US_COLUMN)}
							>
								{v.name}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					<tr>
						<th scope="row" className={ROW_LABEL}>
							Monthly price for {crew} {people(crew)}
						</th>
						{vendors.map((v) => {
							const quote = quoteFor(v, crew);
							return (
								<Cell key={v.key} v={v}>
									{quote ? (
										<span key={crew} className="block">
											<span className="block text-xl font-semibold tabular-nums tracking-[-0.02em] text-(--ink)">
												{money(quote.monthly)}
												<span className="ml-[3px] text-xs font-medium tracking-normal text-(--ink-3)">
													/mo
												</span>
											</span>
											<span className="mt-0.5 block text-xs text-(--ink-3)">
												{quote.planName} plan
											</span>
										</span>
									) : (
										<span className="block text-xl">
											<Unpublished />
										</span>
									)}
								</Cell>
							);
						})}
					</tr>

					{FEATURE_ROWS.map((row, i) => (
						<tr key={row.label}>
							<th scope="row" className={ROW_LABEL}>
								{row.label}
							</th>
							{vendors.map((v) => (
								<Cell key={v.key} v={v}>
									<FeatureValue
										cell={row.cells[v.key]}
										v={v}
										crew={crew}
										index={i}
									/>
								</Cell>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

const SOURCE_URL = Object.fromEntries(
	FOOTNOTE_SOURCES.map((s) => [s.name, s.url]),
);

function Source({ name }: { name: (typeof FOOTNOTE_SOURCES)[number]["name"] }) {
	return (
		<a
			href={SOURCE_URL[name]}
			target="_blank"
			rel="noopener noreferrer"
			className="underline decoration-(--rule-3) underline-offset-2 transition-colors hover:text-(--ink) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--accent-ink)"
		>
			{name}
		</a>
	);
}

function Footnote() {
	return (
		<div className="grid max-w-[46rem] gap-2 text-xs leading-[1.65] text-(--ink-2)">
			<p>
				<Check
					aria-hidden="true"
					className="mr-1 inline size-3.5 align-[-2px]"
				/>{" "}
				Included at the price shown. &ldquo;Needs&rdquo; plus a plan name means
				you&rsquo;d have to move up to that plan to get it. &ldquo;Not
				published&rdquo; means we found nothing about it on the vendor&rsquo;s
				own pages.
			</p>
			<p>
				Prices are month-to-month list prices from the <Source name="Jobber" />,{" "}
				<Source name="Housecall Pro" /> and <Source name="Joby" /> pricing
				pages, read on {RETRIEVED_LABEL}. Each is the cheapest plan that covers
				your crew. Paying yearly costs less: Jobber from {money(29)} a month,
				Housecall Pro from {money(59)} a month, OneTool{" "}
				{money(BUSINESS_YEARLY_USD)} a year. Joby publishes no yearly rate.{" "}
				<Source name="Workiz" /> publishes no base price, so it isn&rsquo;t
				listed.
			</p>
		</div>
	);
}

export function Compare() {
	const [crew, setCrew] = useState<CrewSize>(DEFAULT_CREW);
	const [picked, setPicked] = useState<VendorKey | null>(null);
	const cheapest = cheapestRival(crew);
	const cheapestVendor = cheapest ? vendor(cheapest.key) : RIVALS[0];
	// Server HTML carries both layouts (CSS picks one); after hydration only the matching one stays in the DOM.
	const narrow = useMediaQuery("(max-width: 767px)");
	// Only phones show the picker, so wider screens keep comparing against the cheapest rival.
	const rival = narrow && picked ? vendor(picked) : cheapestVendor;

	return (
		<Section id="compare" scheme="sheet">
			<div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
				<SectionHeading className="mt-0 max-w-[16ch]">
					What the same crew costs elsewhere.
				</SectionHeading>
				<Lede className="mt-0 max-w-[30rem]">
					See how published monthly prices change as your crew grows.
					OneTool&rsquo;s Business price stays flat through 20 seats.
				</Lede>
			</div>

			<div className="mt-[clamp(40px,6vw,80px)] grid gap-6">
				<div className="grid gap-4">
					<CrewStepper crew={crew} onChange={setCrew} />
					<SavingsLine crew={crew} rival={rival} />
				</div>

				{narrow !== false && (
					<div className="grid gap-4 md:hidden">
						<RivalPicker rival={rival} onChange={setPicked} />
						<LedgerTable crew={crew} vendors={[US, rival]} />
					</div>
				)}
				{narrow !== true && (
					<div className="hidden md:block">
						<LedgerTable crew={crew} vendors={VENDORS} />
					</div>
				)}

				<Footnote />
			</div>
		</Section>
	);
}
