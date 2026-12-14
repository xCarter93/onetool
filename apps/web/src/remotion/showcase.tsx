import { linearTiming, TransitionSeries } from "@remotion/transitions";
import { fade } from "@remotion/transitions/fade";
import { slide } from "@remotion/transitions/slide";
import React from "react";
import {
	AbsoluteFill,
	Img,
	staticFile,
	useCurrentFrame,
	useVideoConfig,
} from "remotion";
import { fadeUp, pop, progress } from "./lib/anim";
import { ASSISTANT_DURATION, Assistant } from "./scenes/assistant";
import { AUTOMATIONS_DURATION, Automations } from "./scenes/automations";
import { CLIENTS_DURATION, Clients } from "./scenes/clients";
import { QUOTE_TO_PAID_DURATION, QuoteToPaid } from "./scenes/quote-to-paid";
import { REPORTS_DURATION, Reports } from "./scenes/reports";
import { ROUTING_DURATION, Routing } from "./scenes/routing";
import { TASKS_DURATION, TasksSchedule } from "./scenes/tasks-schedule";
import { useTheme } from "./ui/primitives";

const T = 18; // transition length

// The scenes' own duration constants — a hardcoded copy silently cut the
// automations scene 30 frames short of its run toast.
const SCENE_DURATIONS = [
	CLIENTS_DURATION,
	QUOTE_TO_PAID_DURATION,
	TASKS_DURATION,
	ROUTING_DURATION,
	AUTOMATIONS_DURATION,
	ASSISTANT_DURATION,
	REPORTS_DURATION,
];

const INTRO = 90;
const OUTRO = 120;

export const SHOWCASE_DURATION =
	INTRO +
	OUTRO +
	SCENE_DURATIONS.reduce((sum, d) => sum + d, 0) -
	T * (SCENE_DURATIONS.length + 1);

const Intro: React.FC = () => {
	const frame = useCurrentFrame();
	const { fps } = useVideoConfig();
	const t = useTheme();
	return (
		<AbsoluteFill
			style={{
				backgroundColor: t.bg,
				alignItems: "center",
				justifyContent: "center",
				gap: 26,
			}}
		>
			<Img
				src={staticFile("OneTool-mark.png")}
				style={{
					height: 130,
					// Entrances start from 0.92, never 0 — nothing appears from nothing.
					scale: String(0.92 + pop(frame, fps, 5) * 0.08),
					filter: `drop-shadow(0 20px 40px color-mix(in oklch, ${t.primary} 30%, transparent))`,
				}}
			/>
			<div
				style={{
					fontSize: 68,
					fontWeight: 700,
					color: t.fg,
					...fadeUp(frame, 16, 16),
				}}
			>
				Run your business on OneTool
			</div>
			<div style={{ fontSize: 28, color: t.mutedFg, ...fadeUp(frame, 28, 16) }}>
				Clients, quotes, invoices, crews, and payments in one calm workspace.
			</div>
		</AbsoluteFill>
	);
};

const Outro: React.FC = () => {
	const frame = useCurrentFrame();
	const { fps } = useVideoConfig();
	const t = useTheme();
	return (
		<AbsoluteFill
			style={{
				backgroundColor: t.bg,
				alignItems: "center",
				justifyContent: "center",
				gap: 30,
			}}
		>
			<div
				style={{
					fontSize: 64,
					fontWeight: 700,
					color: t.fg,
					textAlign: "center",
					lineHeight: 1.15,
					...fadeUp(frame, 6, 16),
				}}
			>
				Look professional.
				<br />
				Spend less time in the office.
			</div>
			<div
				style={{
					display: "inline-flex",
					alignItems: "center",
					gap: 12,
					backgroundColor: t.primary,
					color: t.primaryFg,
					fontSize: 28,
					fontWeight: 600,
					borderRadius: 14,
					padding: "18px 38px",
					scale: String(0.92 + pop(frame, fps, 26) * 0.08),
					boxShadow: `0 16px 44px color-mix(in oklch, ${t.primary} 38%, transparent)`,
				}}
			>
				Start free with OneTool
				<svg
					width={26}
					height={26}
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth={2.4}
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					<path d="M5 12h14M13 5l7 7-7 7" />
				</svg>
			</div>
			<div
				style={{
					fontSize: 21,
					color: t.mutedFg,
					opacity: progress(frame, 40, 14),
				}}
			>
				Free plan · no card required
			</div>
		</AbsoluteFill>
	);
};

/** The full landing reel: intro → 7 feature scenes → CTA, seamless transitions. */
export const Showcase: React.FC = () => {
	return (
		<TransitionSeries>
			<TransitionSeries.Sequence durationInFrames={INTRO} name="Intro">
				<Intro />
			</TransitionSeries.Sequence>
			<TransitionSeries.Transition
				timing={linearTiming({ durationInFrames: T })}
				presentation={fade()}
			/>
			<TransitionSeries.Sequence
				durationInFrames={CLIENTS_DURATION}
				name="Clients"
			>
				<Clients />
			</TransitionSeries.Sequence>
			<TransitionSeries.Transition
				timing={linearTiming({ durationInFrames: T })}
				presentation={slide({ direction: "from-right" })}
			/>
			<TransitionSeries.Sequence
				durationInFrames={QUOTE_TO_PAID_DURATION}
				name="Quotes → Paid"
			>
				<QuoteToPaid />
			</TransitionSeries.Sequence>
			<TransitionSeries.Transition
				timing={linearTiming({ durationInFrames: T })}
				presentation={slide({ direction: "from-bottom" })}
			/>
			<TransitionSeries.Sequence durationInFrames={TASKS_DURATION} name="Tasks">
				<TasksSchedule />
			</TransitionSeries.Sequence>
			<TransitionSeries.Transition
				timing={linearTiming({ durationInFrames: T })}
				presentation={slide({ direction: "from-right" })}
			/>
			<TransitionSeries.Sequence
				durationInFrames={ROUTING_DURATION}
				name="Routing"
			>
				<Routing />
			</TransitionSeries.Sequence>
			<TransitionSeries.Transition
				timing={linearTiming({ durationInFrames: T })}
				presentation={slide({ direction: "from-bottom" })}
			/>
			<TransitionSeries.Sequence
				durationInFrames={AUTOMATIONS_DURATION}
				name="Automations"
			>
				<Automations />
			</TransitionSeries.Sequence>
			<TransitionSeries.Transition
				timing={linearTiming({ durationInFrames: T })}
				presentation={slide({ direction: "from-right" })}
			/>
			<TransitionSeries.Sequence
				durationInFrames={ASSISTANT_DURATION}
				name="Assistant"
			>
				<Assistant />
			</TransitionSeries.Sequence>
			<TransitionSeries.Transition
				timing={linearTiming({ durationInFrames: T })}
				presentation={fade()}
			/>
			<TransitionSeries.Sequence
				durationInFrames={REPORTS_DURATION}
				name="Reports"
			>
				<Reports />
			</TransitionSeries.Sequence>
			<TransitionSeries.Transition
				timing={linearTiming({ durationInFrames: T })}
				presentation={fade()}
			/>
			<TransitionSeries.Sequence durationInFrames={OUTRO} name="Outro">
				<Outro />
			</TransitionSeries.Sequence>
		</TransitionSeries>
	);
};
