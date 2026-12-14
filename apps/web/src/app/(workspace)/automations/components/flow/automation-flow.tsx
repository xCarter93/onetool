"use client";

import {
	Background,
	BackgroundVariant,
	type Edge,
	type FitViewOptions,
	type Node,
	type NodeMouseHandler,
	type OnMoveEnd,
	PanOnScrollMode,
	ReactFlow,
	useEdgesState,
	useNodesState,
	useReactFlow,
} from "@xyflow/react";
import { useTheme } from "next-themes";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import {
	computeDerivedLayout,
	getDefaultNodeSize,
} from "../../lib/derived-layout";
import {
	applyDerivedLayout,
	isContainerId,
	isGhostId,
	isMergeId,
	isTerminalId,
	TRIGGER_NODE_ID,
	TRIGGER_PLACEHOLDER_ID,
} from "../../lib/flow-adapter";
import type { AppEdge, AppNode } from "../../lib/node-types";
import { HoveredEdgeContext } from "./edge-hover-context";
import { type NodeActions, NodeActionsContext } from "./node-actions-context";
import "@xyflow/react/dist/style.css";
import "./flow-theme.css";
import { ActionNodeRF } from "./action-node-rf";
import { TerminalNodeRF } from "./add-step-node-rf";
import { AdjustTimeNodeRF } from "./adjust-time-node-rf";
import { AfterLastEdge } from "./after-last-edge";
import { AggregateNodeRF } from "./aggregate-node-rf";
import { BranchGhostNodeRF } from "./branch-ghost-node-rf";
import { BranchLabelEdge } from "./branch-label-edge";
import { ConditionNodeRF } from "./condition-node-rf";
import { DelayNodeRF } from "./delay-node-rf";
import { DelayUntilNodeRF } from "./delay-until-node-rf";
import { EndNodeRF } from "./end-node-rf";
import { FetchNodeRF } from "./fetch-node-rf";
import { LoopBackEdge } from "./loop-back-edge";
import { LoopContainerNodeRF } from "./loop-container-node-rf";
import { LoopNodeRF } from "./loop-node-rf";
import { MergeInEdge } from "./merge-in-edge";
import { MergeNodeRF } from "./merge-node-rf";
import { NextItemNodeRF } from "./next-item-node-rf";
import { PlaceholderNodeRF } from "./placeholder-node-rf";
import { PlusButtonEdge } from "./plus-button-edge";
import { TriggerNodeRF } from "./trigger-node-rf";
import { TriggerPlaceholderNodeRF } from "./trigger-placeholder-node-rf";

// CRITICAL: Define outside component to avoid React Flow re-render warnings
const nodeTypes = {
	triggerNode: TriggerNodeRF,
	conditionNode: ConditionNodeRF,
	actionNode: ActionNodeRF,
	fetchNode: FetchNodeRF,
	loopNode: LoopNodeRF,
	aggregateNode: AggregateNodeRF,
	adjustTimeNode: AdjustTimeNodeRF,
	delayNode: DelayNodeRF,
	delayUntilNode: DelayUntilNodeRF,
	endNode: EndNodeRF,
	nextItemNode: NextItemNodeRF,
	terminalNode: TerminalNodeRF,
	triggerPlaceholderNode: TriggerPlaceholderNodeRF,
	placeholderNode: PlaceholderNodeRF,
	loopContainerNode: LoopContainerNodeRF,
	mergeNode: MergeNodeRF,
	branchGhostNode: BranchGhostNodeRF,
};

const edgeTypes = {
	straightEdge: PlusButtonEdge,
	branchLabelEdge: BranchLabelEdge,
	loopBackEdge: LoopBackEdge,
	afterLastEdge: AfterLastEdge,
	mergeInEdge: MergeInEdge,
};

const LAYOUT_ANIMATION_MS = 220;

// Module constant: React Flow syncs this into its store by reference equality,
// so an inline literal would re-render every edge on every host render.
const DEFAULT_EDGE_OPTIONS = { interactionWidth: 24 } as const;

const CAMERA_MS = 300;
const FIT_TOP = 24;
// Clears the bottom assistant notch.
const FIT_BOTTOM = 72;

/** Canvas width covered by the floating panels on each side, in px. */
export interface CanvasReserve {
	left: number;
	right: number;
}

/**
 * Left: the 320px WorkflowDrawer, or its 40px rail when collapsed. Right: the
 * 440px config panel. Below md both panels cover the whole canvas, so only a gutter.
 */
export function useCanvasReserve(
	drawerOpen: boolean,
	sidebarOpen: boolean,
): CanvasReserve {
	const narrow = useIsMobile();
	return useMemo(
		() =>
			narrow
				? { left: 16, right: 16 }
				: { left: drawerOpen ? 340 : 64, right: sidebarOpen ? 460 : 24 },
		[drawerOpen, narrow, sidebarOpen],
	);
}

// maxZoom:1 means small graphs re-center rather than grow.
export function fitViewOptionsFor(
	reserve: CanvasReserve,
	duration: number,
): FitViewOptions {
	return {
		padding: {
			top: `${FIT_TOP}px`,
			right: `${reserve.right}px`,
			bottom: `${FIT_BOTTOM}px`,
			left: `${reserve.left}px`,
		},
		duration,
		maxZoom: 1,
	};
}

function prefersReducedMotion() {
	return (
		typeof window !== "undefined" &&
		window.matchMedia("(prefers-reduced-motion: reduce)").matches
	);
}

/** Camera duration for fitView/setCenter/zoom calls; 0 under reduced motion. */
export function cameraMs(ms = CAMERA_MS) {
	return prefersReducedMotion() ? 0 : ms;
}

interface AutomationFlowProps {
	nodes: Node[];
	edges: Edge[];
	reserve: CanvasReserve;
	onNodeClick?: (nodeId: string) => void;
	onPaneClick?: () => void;
	onDeleteNode?: (nodeId: string) => void;
	onDuplicateNode?: (nodeId: string) => void;
	/** Callback ref that receives a navigate function once React Flow is ready */
	onNavigateReady?: (navigateFn: (nodeId: string) => void) => void;
	/** Test run on the canvas; a new id resumes following after a manual pan. */
	runId?: string;
	/** Running step of a live run; the viewport follows it until the user pans. */
	followNodeId?: string;
}

function AutomationFlowInner({
	nodes: incomingNodes,
	edges: incomingEdges,
	onNodeClick,
	onPaneClick,
	onDeleteNode,
	onDuplicateNode,
	onNavigateReady,
	reserve,
	runId,
	followNodeId,
}: AutomationFlowProps) {
	const { fitView, setCenter, setViewport, getZoom } = useReactFlow();
	// React Flow defaults to colorMode="light", stamping `.light` on its
	// container — which re-resolves the app's .light theme tokens over the
	// whole canvas subtree in dark mode. Keep it synced to the real theme.
	const { resolvedTheme } = useTheme();
	const [nodes, setNodes, onNodesChange] = useNodesState(incomingNodes);
	const [edges, setEdges, onEdgesChange] = useEdgesState(incomingEdges);
	const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);

	const nodesRef = useRef(nodes);
	// Synced in an effect (not during render) — defined before the layout
	// effect below so it always sees fresh nodes.
	useEffect(() => {
		nodesRef.current = nodes;
	}, [nodes]);
	const animRef = useRef<number | null>(null);
	const layoutSigRef = useRef("");
	const idsSigRef = useRef(incomingNodes.map((n) => n.id).join(","));
	// True at mount so the first measured layout refits (estimate heights may be off).
	const pendingFitRef = useRef(true);
	// The load fit lands without a glide; later fits animate.
	const hasFitRef = useRef(false);
	const reserveRef = useRef(reserve);
	const [initialFitOptions] = useState(() => fitViewOptionsFor(reserve, 0));
	// Ids ever seen — newly appearing nodes get the flow-node-enter settle
	// animation stamped on their very first commit (before measurement lands),
	// so the animation's first visible frame is the node's first visible frame.
	const seenIdsRef = useRef<Set<string>>(
		new Set(incomingNodes.map((n) => n.id)),
	);

	useEffect(() => {
		return () => {
			if (animRef.current !== null) cancelAnimationFrame(animRef.current);
		};
	}, []);

	useEffect(() => {
		// Structural change (insert/delete/replace) -> refit once the measured
		// re-layout lands. Measurement-only changes never move the viewport.
		const idsSig = incomingNodes.map((n) => n.id).join(",");
		let nodesToSet = incomingNodes;
		if (idsSig !== idsSigRef.current) {
			idsSigRef.current = idsSig;
			pendingFitRef.current = true;
			// An in-flight tween captured the pre-edit graph; its remaining
			// frames would overwrite the new node array with the old one.
			if (animRef.current !== null) {
				cancelAnimationFrame(animRef.current);
				animRef.current = null;
			}
			const entering = new Set<string>();
			for (const n of incomingNodes) {
				if (!seenIdsRef.current.has(n.id)) entering.add(n.id);
			}
			seenIdsRef.current = new Set(incomingNodes.map((n) => n.id));
			if (entering.size > 0) {
				nodesToSet = incomingNodes.map((n) =>
					entering.has(n.id)
						? { ...n, className: cn(n.className, "flow-node-enter") }
						: n,
				);
			}
		}
		setNodes(nodesToSet);
		setEdges(incomingEdges);
	}, [incomingEdges, incomingNodes, setEdges, setNodes]);

	// An edge the pointer was over may have been removed (insert replaces it);
	// validate at render so no edge is ever stuck in the hovered state.
	const validHoveredEdgeId = useMemo(
		() =>
			hoveredEdgeId && edges.some((e) => e.id === hoveredEdgeId)
				? hoveredEdgeId
				: null,
		[edges, hoveredEdgeId],
	);

	/**
	 * Tween node positions to the new layout so edges (which derive from node
	 * positions each frame) follow smoothly. Container dimensions interpolate
	 * alongside so the frame keeps enclosing its body mid-animation.
	 */
	const applyLayoutAnimated = useCallback(
		(targetNodes: Node[], targetEdges: Edge[]) => {
			if (animRef.current !== null) cancelAnimationFrame(animRef.current);
			setEdges(targetEdges);

			const prevById = new Map(nodesRef.current.map((n) => [n.id, n]));
			const reduced = prefersReducedMotion();
			const moved = targetNodes.some((n) => {
				const prev = prevById.get(n.id);
				if (!prev) return false; // new nodes appear in place
				return (
					Math.abs(prev.position.x - n.position.x) > 0.5 ||
					Math.abs(prev.position.y - n.position.y) > 0.5
				);
			});

			const finishFit = () => {
				if (pendingFitRef.current) {
					pendingFitRef.current = false;
					const duration = hasFitRef.current ? cameraMs() : 0;
					hasFitRef.current = true;
					requestAnimationFrame(() => {
						fitView(fitViewOptionsFor(reserveRef.current, duration));
					});
				}
			};

			if (reduced || !moved) {
				setNodes(targetNodes);
				finishFit();
				return;
			}

			const start = performance.now();
			const step = (now: number) => {
				const t = Math.min(1, (now - start) / LAYOUT_ANIMATION_MS);
				const ease = 1 - Math.pow(1 - t, 3);
				setNodes(
					targetNodes.map((n) => {
						const prev = prevById.get(n.id);
						if (!prev) return n;
						const next = {
							...n,
							position: {
								x: prev.position.x + (n.position.x - prev.position.x) * ease,
								y: prev.position.y + (n.position.y - prev.position.y) * ease,
							},
						};
						if (isContainerId(n.id)) {
							const prevData = prev.data as { width?: number; height?: number };
							const targetData = n.data as { width?: number; height?: number };
							next.data = {
								...n.data,
								width:
									(prevData?.width ?? targetData.width ?? 0) +
									((targetData.width ?? 0) -
										(prevData?.width ?? targetData.width ?? 0)) *
										ease,
								height:
									(prevData?.height ?? targetData.height ?? 0) +
									((targetData.height ?? 0) -
										(prevData?.height ?? targetData.height ?? 0)) *
										ease,
							};
						}
						return next;
					}),
				);
				if (t < 1) {
					animRef.current = requestAnimationFrame(step);
				} else {
					animRef.current = null;
					finishFit();
				}
			};
			animRef.current = requestAnimationFrame(step);
		},
		[fitView, setEdges, setNodes],
	);

	// Re-run layout whenever real DOM measurements land or change. The
	// signature guards against loops: identical sizes -> identical layout.
	useEffect(() => {
		const sizeSig = nodes
			.filter((n) => !isContainerId(n.id))
			.map(
				(n) => `${n.id}:${n.measured?.width ?? 0}x${n.measured?.height ?? 0}`,
			)
			.join("|");
		const sig = `${sizeSig}||${edges.map((e) => e.id).join(",")}`;
		if (sig === layoutSigRef.current) return;

		const hasMeasurements = nodes.some(
			(n) =>
				!isContainerId(n.id) &&
				!isTerminalId(n.id) &&
				n.measured?.width &&
				n.measured?.height,
		);
		if (!hasMeasurements) return;
		layoutSigRef.current = sig;

		const byId = new Map(nodes.map((n) => [n.id, n]));
		const rootId = byId.has(TRIGGER_NODE_ID)
			? TRIGGER_NODE_ID
			: TRIGGER_PLACEHOLDER_ID;
		const layout = computeDerivedLayout(nodes, edges, rootId, (id, type) => {
			const n = byId.get(id);
			return n?.measured?.width && n?.measured?.height
				? { width: n.measured.width, height: n.measured.height }
				: getDefaultNodeSize(type);
		});
		const applied = applyDerivedLayout(
			nodes as AppNode[],
			edges as AppEdge[],
			layout,
		);
		applyLayoutAnimated(applied.nodes, applied.edges);
	}, [applyLayoutAnimated, edges, nodes]);

	// Opening or closing the drawer moves the free band, so reframe; the config
	// panel opens on every node click and leaves the camera alone.
	const fittedLeftRef = useRef(reserve.left);
	useEffect(() => {
		reserveRef.current = reserve;
		if (reserve.left === fittedLeftRef.current) return;
		fittedLeftRef.current = reserve.left;
		fitView(fitViewOptionsFor(reserve, cameraMs()));
	}, [fitView, reserve]);

	const centerOnNode = useCallback(
		(nodeId: string, zoom: number) => {
			const targetNode = nodesRef.current.find((n) => n.id === nodeId);
			if (!targetNode) return false;
			const width = targetNode.measured?.width ?? 300;
			const height = targetNode.measured?.height ?? 60;
			const { left, right } = reserveRef.current;
			// setCenter centers on the whole canvas; offset so the node lands in
			// the middle of the band the panels leave free.
			setCenter(
				targetNode.position.x + width / 2 + (right - left) / 2 / zoom,
				targetNode.position.y + height / 2 + (FIT_BOTTOM - FIT_TOP) / 2 / zoom,
				{ zoom, duration: cameraMs() },
			);
			return true;
		},
		[setCenter],
	);

	// Expose a navigate-to-node function to the parent via callback ref
	const navigateToNode = useCallback(
		(nodeId: string) => {
			if (centerOnNode(nodeId, 1)) onNodeClick?.(nodeId);
		},
		[centerOnNode, onNodeClick],
	);

	// Programmatic viewport moves report a null event, so only a real
	// pan/zoom gesture stops the follow.
	const userMovedRef = useRef(false);
	const handleMoveStart = useCallback(
		(event: MouseEvent | TouchEvent | null) => {
			if (event) userMovedRef.current = true;
		},
		[],
	);

	useEffect(() => {
		userMovedRef.current = false;
	}, [runId]);

	useEffect(() => {
		if (followNodeId && !userMovedRef.current)
			centerOnNode(followNodeId, getZoom());
	}, [followNodeId, centerOnNode, getZoom]);

	useEffect(() => {
		onNavigateReady?.(navigateToNode);
	}, [navigateToNode, onNavigateReady]);

	const handleNodeClick: NodeMouseHandler = useCallback(
		(_event, node) => {
			// Ghost cards handle their own click (insert via their edge);
			// terminal stubs' interaction is their edge's "+" button.
			if (
				isContainerId(node.id) ||
				isMergeId(node.id) ||
				isGhostId(node.id) ||
				isTerminalId(node.id)
			)
				return;
			onNodeClick?.(node.id);
		},
		[onNodeClick],
	);

	const handleEdgeMouseEnter = useCallback(
		(_event: React.MouseEvent, edge: Edge) => setHoveredEdgeId(edge.id),
		[],
	);
	const handleEdgeMouseLeave = useCallback(() => setHoveredEdgeId(null), []);

	const nodeActions = useMemo<NodeActions>(
		() => ({ onDuplicate: onDuplicateNode, onDelete: onDeleteNode }),
		[onDuplicateNode, onDeleteNode],
	);

	// Fit centers on half pixels, which blurs 1px borders and edges; settle each
	// move on whole pixels. The layout tween ends in its own fit, which lands here.
	const snapViewport = useCallback<OnMoveEnd>(
		(_event, viewport) => {
			if (animRef.current !== null) return;
			const x = Math.round(viewport.x);
			const y = Math.round(viewport.y);
			if (x !== viewport.x || y !== viewport.y) {
				void setViewport({ x, y, zoom: viewport.zoom });
			}
		},
		[setViewport],
	);

	const handlePaneClickInternal = useCallback(() => {
		setHoveredEdgeId(null);
		onPaneClick?.();
	}, [onPaneClick]);

	return (
		<HoveredEdgeContext.Provider value={validHoveredEdgeId}>
			<NodeActionsContext.Provider value={nodeActions}>
				<ReactFlow
					colorMode={resolvedTheme === "dark" ? "dark" : "light"}
					nodes={nodes}
					edges={edges}
					onNodesChange={onNodesChange}
					onEdgesChange={onEdgesChange}
					onNodeClick={handleNodeClick}
					onPaneClick={handlePaneClickInternal}
					onMoveStart={handleMoveStart}
					onEdgeMouseEnter={handleEdgeMouseEnter}
					onEdgeMouseLeave={handleEdgeMouseLeave}
					onMoveEnd={snapViewport}
					nodeTypes={nodeTypes}
					edgeTypes={edgeTypes}
					fitView
					fitViewOptions={initialFitOptions}
					nodesDraggable={false}
					nodesFocusable={true}
					edgesFocusable={true}
					nodesConnectable={false}
					edgesReconnectable={false}
					elementsSelectable={true}
					panOnDrag={true}
					// Wheel/trackpad scrolls the canvas like a page (the natural
					// gesture for a vertical builder); pinch or ⌘/Ctrl+wheel zooms.
					panOnScroll={true}
					panOnScrollMode={PanOnScrollMode.Free}
					zoomOnScroll={false}
					zoomOnPinch={true}
					zoomOnDoubleClick={false}
					// Widened invisible hit path (custom edges forward it to
					// BaseEdge) so hovering near an edge lights up its insert "+".
					defaultEdgeOptions={DEFAULT_EDGE_OPTIONS}
					deleteKeyCode={null}
					minZoom={0.3}
					maxZoom={2}
					proOptions={{ hideAttribution: true }}
				>
					<Background
						variant={BackgroundVariant.Dots}
						gap={20}
						size={1}
						className="text-muted-foreground/20! dark:text-muted-foreground/25!"
					/>
				</ReactFlow>
			</NodeActionsContext.Provider>
		</HoveredEdgeContext.Provider>
	);
}

/** Expects a ReactFlowProvider above (the editor screen owns it so the top bar can host zoom controls). */
export function AutomationFlow(props: AutomationFlowProps) {
	return (
		<div className="w-full h-full">
			<AutomationFlowInner {...props} />
		</div>
	);
}
