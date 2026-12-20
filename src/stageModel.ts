// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {MOTION, easeSpring, isReducedMotion} from './motion.js';

const SWITCH_GUARD_MS = 200;
const STRIP_CLEAR_WIDTH = 208;
const STAGE_RIGHT_MARGIN = 18;
const SHRINK_START_OFFSET = 380;
const PARK_EDGE_OFFSET = 195;
const MIN_DRAG_SCALE = 0.28;
const MAX_DRAG_TILT_DEG = 0;

export interface StageGroup {
    id: number;
    windows: Meta.Window[];
    lastUsed: number;
}

export interface SlotRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface DropPoint {
    x: number;
    y: number;
    scale: number;
    tiltDeg: number;
}

export interface WindowDragState {
    active: boolean;
    revealStrip: boolean;
    inParkZone: boolean;
    pointerY: number;
}

export interface StageModelCallbacks {
    onChanged: () => void;
    onGeometryChanged: () => void;
    getSlotRect: (groupId: number) => SlotRect | null;
    onWindowDragUpdate?: (state: WindowDragState) => void;
    getWindowDragInsertIndex?: () => number | undefined;
}

interface ActiveWindowDrag {
    win: Meta.Window;
    actor: Meta.WindowActor;
    preDragRect: {x: number; y: number; width: number; height: number};
    wasMaximized: boolean;
    pivotX: number;
    pivotY: number;
    inParkZone: boolean;
    revealStrip: boolean;
    overlayProxy: Clutter.Actor | null;
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function smoothstep(t: number): number {
    const c = clamp(t, 0, 1);
    return c * c * (3 - 2 * c);
}

/**
 * Manages Stage Manager window groups, strip ordering, active stage state,
 * dynamic drag-to-park scaling with foreground proxy rendering, and stage framing.
 */
export class StageModel {
    private readonly _onChanged: () => void;
    private readonly _onGeometryChanged: () => void;
    private readonly _getSlotRect: (groupId: number) => SlotRect | null;
    private readonly _onWindowDragUpdate?: (state: WindowDragState) => void;
    private readonly _getWindowDragInsertIndex?: () => number | undefined;

    private _enabled = false;
    private _isSwitching = false;
    private _switchGuardId = 0;
    private _refreshIdleId = 0;
    private _geometryIdleId = 0;
    private readonly _pendingWindowIdles = new Set<number>();

    private _nextGroupId = 1;
    private _activeGroupId: number | null = null;
    private _activeDrag: ActiveWindowDrag | null = null;
    private _pendingOverviewWindow: Meta.Window | null = null;

    private readonly _groups = new Map<number, StageGroup>();
    private readonly _windowToGroup = new Map<Meta.Window, number>();
    private readonly _managedMinimized = new Set<Meta.Window>();
    private readonly _trackedWindows = new Set<Meta.Window>();
    private readonly _trackedActors = new Map<Meta.Window, Clutter.Actor>();
    /** Ordered list of group IDs for the left strip (top to bottom). */
    private _stripOrder: number[] = [];

    private readonly _windowTracker: Shell.WindowTracker;

    constructor(callbacks: StageModelCallbacks) {
        this._onChanged = callbacks.onChanged;
        this._onGeometryChanged = callbacks.onGeometryChanged;
        this._getSlotRect = callbacks.getSlotRect;
        this._onWindowDragUpdate = callbacks.onWindowDragUpdate;
        this._getWindowDragInsertIndex = callbacks.getWindowDragInsertIndex;
        this._windowTracker = Shell.WindowTracker.get_default();
    }

    get activeGroupId(): number | null {
        return this._activeGroupId;
    }

    get hasActiveStage(): boolean {
        return this._activeGroupId !== null && this.getActiveStageWindows().length > 0;
    }

    enable(): void {
        if (this._enabled)
            return;

        this._enabled = true;
        this._connectGlobalSignals();
        this._initialSync();
    }

    disable({restoreWindows = true}: {restoreWindows?: boolean} = {}): void {
        if (!this._enabled)
            return;

        this._enabled = false;
        this._resetActiveDrag({animate: false});
        this._clearTimers();
        this._disconnectGlobalSignals();

        for (const win of Array.from(this._trackedWindows))
            this._untrackWindow(win);

        if (restoreWindows)
            this._restoreManagedWindows();

        this._groups.clear();
        this._windowToGroup.clear();
        this._managedMinimized.clear();
        this._stripOrder = [];
        this._activeGroupId = null;
        this._pendingOverviewWindow = null;
        this._isSwitching = false;
    }

    /**
     * Returns inactive groups on the current workspace in explicit strip order.
     */
    getStripGroups(maxCount = 5): StageGroup[] {
        this._pruneInvalidWindows();

        const ws = global.workspace_manager.get_active_workspace();
        if (!ws)
            return [];

        const primary = Main.layoutManager.primaryIndex;
        const eligible = new Map<number, StageGroup>();

        for (const group of this._groups.values()) {
            if (group.id === this._activeGroupId)
                continue;

            const wsWindows = group.windows.filter(w =>
                this._isWindowOnWorkspaceAndPrimary(w, ws, primary));
            if (wsWindows.length === 0)
                continue;

            eligible.set(group.id, {
                id: group.id,
                windows: wsWindows,
                lastUsed: group.lastUsed,
            });
        }

        // Ensure every eligible group has an entry in _stripOrder
        const missing: StageGroup[] = [];
        for (const group of eligible.values()) {
            if (!this._stripOrder.includes(group.id))
                missing.push(group);
        }
        missing.sort((a, b) => b.lastUsed - a.lastUsed);
        for (const g of missing)
            this._stripOrder.push(g.id);

        // Clean stale IDs out of _stripOrder
        this._stripOrder = this._stripOrder.filter(id => this._groups.has(id));

        const result: StageGroup[] = [];
        for (const id of this._stripOrder) {
            const g = eligible.get(id);
            if (g)
                result.push(g);
            if (result.length >= maxCount)
                break;
        }

        return result;
    }

    /**
     * Reorders a docked group to `targetVisibleIndex` within the visible strip.
     */
    reorderStripGroup(groupId: number, targetVisibleIndex: number): void {
        if (!this._enabled || !this._groups.has(groupId))
            return;

        const visible = this.getStripGroups(20);
        const visibleIds = visible.map(g => g.id);
        const fromIdx = visibleIds.indexOf(groupId);
        if (fromIdx === -1)
            return;

        const clampedTarget = clamp(targetVisibleIndex, 0, visibleIds.length - 1);
        if (clampedTarget === fromIdx)
            return;

        visibleIds.splice(fromIdx, 1);
        visibleIds.splice(clampedTarget, 0, groupId);

        // Rebuild _stripOrder with the updated visible ordering at the front
        const rest = this._stripOrder.filter(id => !visibleIds.includes(id));
        this._stripOrder = [...visibleIds, ...rest];

        this._scheduleRefresh();
    }

    /**
     * Returns visible windows in the active stage on the current workspace.
     */
    getActiveStageWindows(): Meta.Window[] {
        if (this._activeGroupId === null)
            return [];

        const group = this._groups.get(this._activeGroupId);
        if (!group)
            return [];

        const ws = global.workspace_manager.get_active_workspace();
        if (!ws)
            return [];

        const primary = Main.layoutManager.primaryIndex;
        return group.windows.filter(w =>
            !w.minimized &&
            this._isWindowOnWorkspaceAndPrimary(w, ws, primary));
    }

    /**
     * Switches the active stage to the specified group, minimizing other groups
     * and framing non-maximized windows cleanly in the center-right stage area.
     */
    activateGroup(
        groupId: number,
        preferredFocusWindow: Meta.Window | null = null,
        {dropPoint}: {dropPoint?: DropPoint} = {}
    ): void {
        if (!this._enabled)
            return;

        const targetGroup = this._groups.get(groupId);
        if (!targetGroup || targetGroup.windows.length === 0)
            return;

        const ws = global.workspace_manager.get_active_workspace();
        if (!ws)
            return;

        this._beginSwitchGuard();

        const primary = Main.layoutManager.primaryIndex;
        const now = global.get_current_time();
        const previousActiveId = this._activeGroupId;
        const incomingSlotRect = !dropPoint ? this._getSlotRect(groupId) : null;
        const clickedStripIdx = this._stripOrder.indexOf(groupId);
        const swapInPlace =
            previousActiveId !== null &&
            previousActiveId !== groupId &&
            this._groups.has(previousActiveId) &&
            clickedStripIdx !== -1;

        // Minimize all other groups on this workspace & primary monitor
        for (const group of this._groups.values()) {
            if (group.id === groupId)
                continue;

            const animSlotGroupId = (swapInPlace && group.id === previousActiveId)
                ? groupId
                : group.id;

            for (const win of group.windows) {
                if (!this._isWindowOnWorkspaceAndPrimary(win, ws, primary))
                    continue;
                if (!win.minimized && win.can_minimize()) {
                    const outActor = win.get_compositor_private() as Meta.WindowActor | null;
                    if (outActor)
                        this._resetWindowActorTransformsImmediate(outActor);
                    this._applySlotGeometry(win, animSlotGroupId);
                    this._managedMinimized.add(win);
                    win.minimize();
                }
            }
        }

        // Swap the outgoing active stage directly into the clicked card's dock slot
        // (or place it at the top when activating a newly opened / unlisted app)
        if (previousActiveId !== null && previousActiveId !== groupId && this._groups.has(previousActiveId)) {
            const prevIdx = this._stripOrder.indexOf(previousActiveId);
            if (prevIdx !== -1)
                this._stripOrder.splice(prevIdx, 1);

            const slotIdx = this._stripOrder.indexOf(groupId);
            if (slotIdx !== -1)
                this._stripOrder[slotIdx] = previousActiveId;
            else
                this._stripOrder.unshift(previousActiveId);
        } else {
            this._stripOrder = this._stripOrder.filter(id => id !== groupId);
        }

        // Bring target group windows onto the stage
        this._activeGroupId = groupId;
        targetGroup.lastUsed = Date.now();

        const targetWsWindows = targetGroup.windows.filter(w =>
            this._isWindowOnWorkspaceAndPrimary(w, ws, primary));

        if (dropPoint)
            this._positionDroppedWindows(targetWsWindows, dropPoint);

        const springEnterWindows: Meta.Window[] = [];
        const useSpringEntrance = !dropPoint && !isReducedMotion();

        targetWsWindows.forEach((win, idx) => {
            this._managedMinimized.delete(win);
            if (!dropPoint)
                this._ensureWindowInStageArea(win, idx);

            if (win.minimized) {
                const actor = win.get_compositor_private() as Meta.WindowActor | null;
                if (dropPoint) {
                    if (actor)
                        Main.wm.skipNextEffect(actor);
                } else if (useSpringEntrance && actor) {
                    Main.wm.skipNextEffect(actor);
                    springEnterWindows.push(win);
                } else {
                    this._applySlotGeometry(win, groupId);
                }
                win.unminimize();
            }
            win.raise();
        });

        if (dropPoint) {
            this._positionDroppedWindows(targetWsWindows, dropPoint);
            this._animatePartialDropExpand(targetWsWindows, dropPoint);
        } else if (springEnterWindows.length > 0) {
            this._animateStageWindowEntrance(springEnterWindows, incomingSlotRect);
        }

        const focusWin = preferredFocusWindow && targetWsWindows.includes(preferredFocusWindow)
            ? preferredFocusWindow
            : targetWsWindows[targetWsWindows.length - 1] ?? null;

        if (focusWin)
            focusWin.activate(now);

        this._scheduleRefresh();
        this._scheduleGeometryUpdate();
    }

    /**
     * Merges a strip group into the currently active stage so their windows appear together.
     * When `dropPoint` is provided (drag-and-drop), skips Mutter's unminimize zoom-from-dock
     * animation and places the window immediately where it was released.
     */
    mergeGroupIntoActive(sourceGroupId: number, dropPoint?: DropPoint): void {
        if (!this._enabled)
            return;

        if (this._activeGroupId === null || !this._groups.has(this._activeGroupId)) {
            this.activateGroup(sourceGroupId, null, {dropPoint});
            return;
        }

        if (sourceGroupId === this._activeGroupId)
            return;

        const sourceGroup = this._groups.get(sourceGroupId);
        const activeGroup = this._groups.get(this._activeGroupId);
        if (!sourceGroup || !activeGroup)
            return;

        this._beginSwitchGuard();

        const now = global.get_current_time();
        const movedWindows = [...sourceGroup.windows];
        const sourceSlotRect = !dropPoint ? this._getSlotRect(sourceGroupId) : null;

        if (dropPoint)
            this._positionDroppedWindows(movedWindows, dropPoint);

        const springEnterWindows: Meta.Window[] = [];
        const useSpringEntrance = !dropPoint && !isReducedMotion();

        movedWindows.forEach((win, idx) => {
            if (!activeGroup.windows.includes(win))
                activeGroup.windows.push(win);
            this._windowToGroup.set(win, activeGroup.id);

            this._managedMinimized.delete(win);
            if (!dropPoint)
                this._ensureWindowInStageArea(win, idx);

            if (win.minimized) {
                const actor = win.get_compositor_private() as Meta.WindowActor | null;
                if (dropPoint) {
                    if (actor)
                        Main.wm.skipNextEffect(actor);
                } else if (useSpringEntrance && actor) {
                    Main.wm.skipNextEffect(actor);
                    springEnterWindows.push(win);
                } else {
                    this._applySlotGeometry(win, sourceGroupId);
                }
                win.unminimize();
            }
            win.raise();
        });

        if (dropPoint) {
            this._positionDroppedWindows(movedWindows, dropPoint);
            this._animatePartialDropExpand(movedWindows, dropPoint);
        } else if (springEnterWindows.length > 0) {
            this._animateStageWindowEntrance(springEnterWindows, sourceSlotRect);
        }

        this._groups.delete(sourceGroupId);
        this._stripOrder = this._stripOrder.filter(id => id !== sourceGroupId);
        activeGroup.lastUsed = Date.now();

        const lastMoved = movedWindows[movedWindows.length - 1];
        if (lastMoved)
            lastMoved.activate(now);

        this._scheduleRefresh();
        this._scheduleGeometryUpdate();
    }

    /**
     * Parks an active-stage window back into the left strip at `targetIndex` (defaults to top).
     */
    parkWindowInStrip(
        win: Meta.Window,
        restoreRect?: {x: number; y: number; width: number; height: number},
        {skipAnimation = false, targetIndex = 0}: {skipAnimation?: boolean; targetIndex?: number} = {}
    ): void {
        if (!this._enabled || !win.can_minimize())
            return;

        const groupId = this._windowToGroup.get(win);
        if (groupId === undefined)
            return;

        this._beginSwitchGuard();

        let targetGroupId = groupId;
        const group = this._groups.get(groupId);
        if (group && group.windows.length > 1) {
            group.windows = group.windows.filter(w => w !== win);
            targetGroupId = this._createGroup([win]);
            this._windowToGroup.set(win, targetGroupId);
        } else if (groupId === this._activeGroupId) {
            this._activeGroupId = null;
        }

        // Insert into the user's chosen strip slot (e.g., top, between cards, or bottom)
        const visibleIds = this.getStripGroups(20)
            .map(g => g.id)
            .filter(id => id !== targetGroupId);
        const clampedIdx = clamp(targetIndex, 0, visibleIds.length);
        visibleIds.splice(clampedIdx, 0, targetGroupId);
        const rest = this._stripOrder.filter(id => !visibleIds.includes(id));
        this._stripOrder = [...visibleIds, ...rest];

        // Undo edge-tile or half-screen snapping if Mutter triggered it near the left edge
        if (win.is_maximized() || win.maximized_horizontally || win.maximized_vertically)
            win.unmaximize();

        if (restoreRect && restoreRect.width > 0 && restoreRect.height > 0) {
            const cur = win.get_frame_rect();
            if (Math.abs(cur.width - restoreRect.width) > 4 ||
                Math.abs(cur.height - restoreRect.height) > 4) {
                try {
                    win.move_resize_frame(
                        false,
                        restoreRect.x,
                        restoreRect.y,
                        restoreRect.width,
                        restoreRect.height
                    );
                } catch {
                    // Ignore if window refuses resize
                }
            }
        }

        if (skipAnimation) {
            const actor = win.get_compositor_private() as Meta.WindowActor | null;
            if (actor)
                Main.wm.skipNextEffect(actor);
        } else {
            this._applySlotGeometry(win, targetGroupId);
        }

        this._managedMinimized.add(win);
        win.minimize();

        this._scheduleRefresh();
        this._scheduleGeometryUpdate();
    }

    private _placeInStripOrder(groupId: number, index: number): void {
        this._stripOrder = this._stripOrder.filter(id => id !== groupId);
        this._stripOrder.splice(clamp(index, 0, this._stripOrder.length), 0, groupId);
    }

    private _ensureWindowInStageArea(win: Meta.Window, cascadeIndex = 0): void {
        if (win.is_maximized() || win.maximized_horizontally || win.maximized_vertically)
            return;

        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        const scale = this._getScaleFactor();
        const panelHeight = Main.panel.height || Math.round(32 * scale);
        const rightMargin = Math.round(STAGE_RIGHT_MARGIN * scale);
        const stageMinX = monitor.x + Math.round(STRIP_CLEAR_WIDTH * scale);
        const stageRight = monitor.x + monitor.width - rightMargin;
        const stageAvailW = Math.max(1, stageRight - stageMinX);

        const rect = win.get_frame_rect();
        if (rect.width <= 0 || rect.height <= 0)
            return;

        if (rect.x >= stageMinX)
            return;

        const cascadeStep = Math.round(24 * scale);
        let targetX: number;
        if (rect.width <= stageAvailW) {
            const centeredX = stageMinX + (stageAvailW - rect.width) / 2;
            targetX = clamp(
                centeredX + cascadeIndex * cascadeStep,
                stageMinX,
                Math.max(stageMinX, stageRight - rect.width)
            );
        } else {
            targetX = Math.max(monitor.x + rightMargin, stageRight - rect.width);
        }

        const minY = monitor.y + panelHeight + Math.round(12 * scale);
        const maxY = Math.max(minY, monitor.y + monitor.height - rect.height - rightMargin);
        const targetY = clamp(rect.y, minY, maxY);

        try {
            win.move_frame(false, Math.round(targetX), Math.round(targetY));
        } catch {
            // Ignore if window refuses move
        }
    }

    /**
     * Expressive spring entrance when activating or merging a group from the left strip:
     * glides out from the tilted strip card slot onto the stage with a subtle, weighty overshoot.
     */
    private _animateStageWindowEntrance(windows: Meta.Window[], slotRect: SlotRect | null): void {
        const scale = this._getScaleFactor();

        windows.forEach((win, idx) => {
            const actor = win.get_compositor_private() as Meta.WindowActor | null;
            if (!actor || !actor.get_stage())
                return;

            actor.remove_all_transitions();
            actor.set_pivot_point(0.5, 0.5);

            const isMaximized = win.is_maximized() ||
                win.maximized_horizontally ||
                win.maximized_vertically;

            if (isMaximized) {
                actor.set_scale(0.94, 0.94);
                actor.set_translation(-Math.round(24 * scale), 0, 0);
                actor.rotation_angle_y = 0;
                actor.opacity = 165;
            } else {
                const frame = win.get_frame_rect();
                const frameW = Math.max(1, frame.width);
                const frameH = Math.max(1, frame.height);

                let startScale = 0.35;
                let startDx = -Math.round(140 * scale);
                let startDy = 0;

                if (slotRect && slotRect.width > 10 && slotRect.height > 10) {
                    startScale = clamp(
                        Math.min(slotRect.width / frameW, slotRect.height / frameH),
                        0.22,
                        0.72
                    );
                    const slotCx = slotRect.x + slotRect.width * 0.5;
                    const slotCy = slotRect.y + slotRect.height * 0.5;
                    const frameCx = frame.x + frameW * 0.5;
                    const frameCy = frame.y + frameH * 0.5;
                    startDx = Math.round(slotCx - frameCx);
                    startDy = Math.round(slotCy - frameCy);
                }

                actor.set_scale(startScale, startScale);
                actor.set_translation(startDx, startDy, 0);
                actor.rotation_angle_y = 0;
                actor.opacity = 185;
            }

            easeSpring(actor, MOTION.WINDOW, {
                scale_x: 1.0,
                scale_y: 1.0,
                translation_x: 0,
                translation_y: 0,
                rotation_angle_y: 0,
                opacity: 255,
                duration: isMaximized ? 310 : MOTION.WINDOW.duration,
                opacityDuration: 150,
                delay: idx * 30,
                onComplete: () => {
                    try {
                        if (actor.get_stage())
                            actor.set_pivot_point(0, 0);
                    } catch {
                        // Ignore if actor was destroyed
                    }
                },
            });
        });
    }

    /**
     * When a dragged card is released before reaching full 1:1 scale,
     * smoothly springs the real window in place from its release scale & tilt to 1:1.
     */
    private _animatePartialDropExpand(windows: Meta.Window[], dropPoint: DropPoint): void {
        if (dropPoint.scale >= 0.96)
            return;

        const startScale = clamp(dropPoint.scale, 0.12, 0.95);
        const startTilt = clamp(dropPoint.tiltDeg, 0, 18);

        for (const win of windows) {
            const actor = win.get_compositor_private() as Meta.WindowActor | null;
            if (!actor || !actor.get_stage())
                continue;

            actor.remove_all_transitions();
            actor.set_pivot_point(0.5, 0.5);
            actor.set_scale(startScale, startScale);
            actor.rotation_angle_y = startTilt;

            easeSpring(actor, MOTION.WINDOW, {
                scale_x: 1.0,
                scale_y: 1.0,
                rotation_angle_y: 0,
                duration: 320,
                onComplete: () => {
                    try {
                        if (actor.get_stage())
                            actor.set_pivot_point(0, 0);
                    } catch {
                        // Ignore if actor was destroyed
                    }
                },
            });
        }
    }

    private _resetWindowActorTransformsImmediate(actor: Meta.WindowActor): void {
        try {
            if (!actor.get_stage())
                return;
            actor.remove_all_transitions();
            actor.set_translation(0, 0, 0);
            actor.set_scale(1.0, 1.0);
            actor.rotation_angle_y = 0;
            actor.opacity = 255;
            actor.set_pivot_point(0, 0);
        } catch {
            // Actor may already be disposed
        }
    }

    private _positionDroppedWindows(windows: Meta.Window[], dropPoint: DropPoint): void {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        const scale = this._getScaleFactor();
        const panelHeight = Main.panel.height || Math.round(32 * scale);
        const margin = Math.round(STAGE_RIGHT_MARGIN * scale);
        const cascadeStep = Math.round(28 * scale);

        windows.forEach((win, idx) => {
            if (win.is_maximized() || win.maximized_horizontally || win.maximized_vertically)
                return;

            const rect = win.get_frame_rect();
            const minX = monitor.x + margin;
            const maxX = Math.max(minX, monitor.x + monitor.width - rect.width - margin);
            const minY = monitor.y + panelHeight + margin;
            const maxY = Math.max(minY, monitor.y + monitor.height - rect.height - margin);

            const desiredX = dropPoint.x - rect.width / 2 + idx * cascadeStep;
            const desiredY = dropPoint.y - rect.height / 2 + idx * cascadeStep;

            const targetX = Math.round(clamp(desiredX, minX, maxX));
            const targetY = Math.round(clamp(desiredY, minY, maxY));

            try {
                win.move_frame(true, targetX, targetY);
            } catch {
                // Ignore if window cannot be moved
            }
        });
    }

    private _connectGlobalSignals(): void {
        global.display.connectObject(
            'window-created', (_display: Meta.Display, win: Meta.Window) => this._onWindowCreated(win),
            'notify::focus-window', () => this._onFocusWindowChanged(),
            'window-entered-monitor', () => this._scheduleRefresh(),
            'grab-op-begin', (_display: Meta.Display, win: Meta.Window | null, op: Meta.GrabOp) =>
                this._onGrabOpBegin(win, op),
            'grab-op-end', (_display: Meta.Display, win: Meta.Window | null, op: Meta.GrabOp) =>
                this._onGrabOpEnd(win, op),
            this
        );

        global.workspace_manager.connectObject(
            'active-workspace-changed', () => this._onWorkspaceChanged(),
            this
        );

        Main.overview.connectObject(
            'hidden', () => this._onOverviewHidden(),
            this
        );
    }

    private _disconnectGlobalSignals(): void {
        global.display.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        Main.overview.disconnectObject(this);
    }

    private _onGrabOpBegin(win: Meta.Window | null, op: Meta.GrabOp): void {
        if (!this._enabled || !win || Main.overview.visible)
            return;

        const isMove =
            op === Meta.GrabOp.MOVING ||
            op === Meta.GrabOp.MOVING_UNCONSTRAINED;
        if (!isMove)
            return;

        const root = this._getRootWindow(win);
        if (!root || !root.can_minimize())
            return;

        const groupId = this._windowToGroup.get(root);
        if (groupId === undefined || groupId !== this._activeGroupId)
            return;

        const actor = root.get_compositor_private() as Meta.WindowActor | null;
        if (!actor)
            return;

        const preRect = root.get_frame_rect();
        const wasMaximized = root.is_maximized() ||
            root.maximized_horizontally ||
            root.maximized_vertically;

        this._resetWindowActorTransformsImmediate(actor);

        const [px, py] = global.get_pointer();
        const [actorX, actorY] = actor.get_transformed_position();
        const [actorW, actorH] = actor.get_size();
        const pivotX = actorW > 0 ? clamp((px - actorX) / actorW, 0.15, 0.85) : 0.5;
        const pivotY = actorH > 0 ? clamp((py - actorY) / actorH, 0.05, 0.25) : 0.12;

        actor.set_pivot_point(pivotX, pivotY);

        this._activeDrag = {
            win: root,
            actor,
            preDragRect: {
                x: preRect.x,
                y: preRect.y,
                width: preRect.width,
                height: preRect.height,
            },
            wasMaximized,
            pivotX,
            pivotY,
            inParkZone: false,
            revealStrip: false,
            overlayProxy: null,
        };
    }

    /**
     * Creates a cropped foreground Clutter.Clone of the dragged window in uiGroup
     * so it renders cleanly ABOVE the left strip cards while shrinking over the dock.
     */
    private _ensureDragOverlayProxy(drag: ActiveWindowDrag): Clutter.Actor | null {
        if (drag.overlayProxy && drag.overlayProxy.get_stage())
            return drag.overlayProxy;

        const frameRect = drag.win.get_frame_rect();
        const bufferRect = drag.win.get_buffer_rect();
        const [actorW, actorH] = drag.actor.get_size();
        const bufW = bufferRect.width > 0 ? bufferRect.width : (actorW > 0 ? actorW : 800);
        const bufH = bufferRect.height > 0 ? bufferRect.height : (actorH > 0 ? actorH : 600);
        const frameW = frameRect.width > 0 ? frameRect.width : bufW;
        const frameH = frameRect.height > 0 ? frameRect.height : bufH;
        const offsetX = Math.max(0, frameRect.x - bufferRect.x);
        const offsetY = Math.max(0, frameRect.y - bufferRect.y);

        const proxy = new Clutter.Actor({
            width: frameW,
            height: frameH,
            clip_to_allocation: true,
        });

        const clone = new Clutter.Clone({
            source: drag.actor,
            x: -offsetX,
            y: -offsetY,
            width: bufW,
            height: bufH,
        });

        Shell.util_set_hidden_from_pick(clone, true);
        Shell.util_set_hidden_from_pick(proxy, true);
        proxy.add_child(clone);

        Main.layoutManager.uiGroup.add_child(proxy);
        if (Main.layoutManager.uiGroup.contains(global.top_window_group))
            Main.layoutManager.uiGroup.set_child_below_sibling(proxy, global.top_window_group);

        drag.overlayProxy = proxy;
        return proxy;
    }

    private _destroyDragOverlayProxy(drag: ActiveWindowDrag | null): void {
        if (!drag || !drag.overlayProxy)
            return;

        try {
            drag.overlayProxy.destroy();
        } catch {
            // Already destroyed
        }
        drag.overlayProxy = null;
    }

    private _onDraggedWindowMoved(): void {
        if (!this._enabled || !this._activeDrag)
            return;

        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        const scale = this._getScaleFactor();
        const [px, py] = global.get_pointer();

        const shrinkStartX = monitor.x + Math.round(SHRINK_START_OFFSET * scale);
        const parkEdgeX = monitor.x + Math.round(PARK_EDGE_OFFSET * scale);
        const rawProgress = (shrinkStartX - px) / Math.max(1, shrinkStartX - parkEdgeX);
        const t = smoothstep(rawProgress);

        const targetScale = 1.0 - t * (1.0 - MIN_DRAG_SCALE);
        const targetTilt = t * MAX_DRAG_TILT_DEG;
        const targetOpacity = Math.round(255 - t * 16);

        const drag = this._activeDrag;
        drag.actor.set_scale(targetScale, targetScale);
        drag.actor.rotation_angle_y = targetTilt;
        drag.actor.opacity = targetOpacity;

        // Render foreground proxy ABOVE strip cards whenever window approaches the left strip
        if (t > 0.04) {
            const proxy = this._ensureDragOverlayProxy(drag);
            if (proxy) {
                const frameRect = drag.win.get_frame_rect();
                const bufferRect = drag.win.get_buffer_rect();
                const offsetX = Math.max(0, frameRect.x - bufferRect.x);
                const offsetY = Math.max(0, frameRect.y - bufferRect.y);
                const [actorW, actorH] = drag.actor.get_size();

                // Map the real actor's pivot point into the cropped frame_rect coordinate space
                const pivotPxX = drag.pivotX * (actorW || frameRect.width) - offsetX;
                const pivotPxY = drag.pivotY * (actorH || frameRect.height) - offsetY;
                const proxyPivotX = frameRect.width > 0 ? clamp(pivotPxX / frameRect.width, 0, 1) : 0.5;
                const proxyPivotY = frameRect.height > 0 ? clamp(pivotPxY / frameRect.height, 0, 1) : 0.15;

                proxy.set_position(frameRect.x, frameRect.y);
                proxy.set_pivot_point(proxyPivotX, proxyPivotY);
                proxy.set_scale(targetScale, targetScale);
                proxy.rotation_angle_y = targetTilt;
                proxy.opacity = targetOpacity;
            }
        } else {
            this._destroyDragOverlayProxy(drag);
        }

        const inParkZone = px <= parkEdgeX;
        const shouldReveal = t > 0.3;
        drag.inParkZone = inParkZone;
        drag.revealStrip = shouldReveal;

        this._onWindowDragUpdate?.({
            active: true,
            revealStrip: shouldReveal,
            inParkZone,
            pointerY: py,
        });
    }

    private _onGrabOpEnd(win: Meta.Window | null, _op: Meta.GrabOp): void {
        if (!this._activeDrag)
            return;

        const drag = this._activeDrag;
        if (win && this._getRootWindow(win) !== drag.win)
            return;

        const monitor = Main.layoutManager.primaryMonitor;
        const scale = this._getScaleFactor();
        const [px, py] = global.get_pointer();
        const parkEdgeX = monitor ? monitor.x + Math.round(PARK_EDGE_OFFSET * scale) : PARK_EDGE_OFFSET;
        const shouldPark = drag.inParkZone || px <= parkEdgeX;

        if (shouldPark && this._enabled) {
            const restoreRect = drag.wasMaximized ? undefined : drag.preDragRect;
            const targetIndex = this._getWindowDragInsertIndex?.() ?? 0;

            this._activeDrag = null;

            const idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._pendingWindowIdles.delete(idleId);
                try {
                    if (this._enabled && drag.win.get_compositor_private()) {
                        this.parkWindowInStrip(drag.win, restoreRect, {
                            skipAnimation: true,
                            targetIndex,
                        });
                    }
                } catch {
                    // Window may have been destroyed
                } finally {
                    this._destroyDragOverlayProxy(drag);
                    this._restoreActorTransforms(drag.actor, {animate: false});

                    const releaseId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                        this._pendingWindowIdles.delete(releaseId);
                        this._onWindowDragUpdate?.({
                            active: false,
                            revealStrip: false,
                            inParkZone: false,
                            pointerY: py,
                        });
                        return GLib.SOURCE_REMOVE;
                    });
                    this._pendingWindowIdles.add(releaseId);
                }
                return GLib.SOURCE_REMOVE;
            });
            this._pendingWindowIdles.add(idleId);
        } else {
            this._resetActiveDrag({animate: true});
        }
    }

    private _resetActiveDrag({
        animate,
        keepStripRevealed = false,
    }: {
        animate: boolean;
        keepStripRevealed?: boolean;
    }): void {
        const drag = this._activeDrag;
        this._activeDrag = null;
        this._destroyDragOverlayProxy(drag);

        if (!keepStripRevealed) {
            this._onWindowDragUpdate?.({
                active: false,
                revealStrip: false,
                inParkZone: false,
                pointerY: 0,
            });
        }

        if (!drag)
            return;

        this._restoreActorTransforms(drag.actor, {animate});
    }

    private _restoreActorTransforms(actor: Meta.WindowActor, {animate}: {animate: boolean}): void {
        try {
            if (!actor.get_stage())
                return;

            if (animate) {
                easeSpring(actor, MOTION.WINDOW, {
                    scale_x: 1.0,
                    scale_y: 1.0,
                    rotation_angle_y: 0,
                    opacity: 255,
                    duration: 300,
                    opacityDuration: 130,
                    onComplete: () => {
                        try {
                            if (actor.get_stage())
                                actor.set_pivot_point(0, 0);
                        } catch {
                            // Ignore if actor was destroyed
                        }
                    },
                });
            } else {
                this._resetWindowActorTransformsImmediate(actor);
            }
        } catch {
            // Actor may already be disposed
        }
    }

    private _initialSync(): void {
        const ws = global.workspace_manager.get_active_workspace();
        if (!ws)
            return;

        const primary = Main.layoutManager.primaryIndex;
        const actors = global.get_window_actors();

        for (const actor of actors) {
            const win = actor.meta_window;
            if (!win || !this._isEligibleWindow(win))
                continue;
            this._trackWindow(win);
            this._assignInitialGroup(win);
        }

        const focusRoot = this._getRootWindow(global.display.get_focus_window());
        let initialGroupId: number | null = null;

        if (focusRoot && this._windowToGroup.has(focusRoot) &&
            this._isWindowOnWorkspaceAndPrimary(focusRoot, ws, primary)) {
            initialGroupId = this._windowToGroup.get(focusRoot) ?? null;
        } else {
            for (let i = actors.length - 1; i >= 0; i--) {
                const win = actors[i]?.meta_window;
                if (win && !win.minimized &&
                    this._windowToGroup.has(win) &&
                    this._isWindowOnWorkspaceAndPrimary(win, ws, primary)) {
                    initialGroupId = this._windowToGroup.get(win) ?? null;
                    break;
                }
            }
        }

        if (initialGroupId !== null) {
            this.activateGroup(initialGroupId, focusRoot);
        } else {
            this._activeGroupId = null;
            this._scheduleRefresh();
            this._scheduleGeometryUpdate();
        }
    }

    private _onWorkspaceChanged(): void {
        if (!this._enabled)
            return;

        const ws = global.workspace_manager.get_active_workspace();
        if (!ws)
            return;

        const primary = Main.layoutManager.primaryIndex;

        for (const actor of global.get_window_actors()) {
            const win = actor.meta_window;
            if (win && this._isEligibleWindow(win) && !this._windowToGroup.has(win)) {
                this._trackWindow(win);
                this._assignInitialGroup(win);
            }
        }

        const focusRoot = this._getRootWindow(global.display.get_focus_window());
        if (focusRoot && this._windowToGroup.has(focusRoot) &&
            this._isWindowOnWorkspaceAndPrimary(focusRoot, ws, primary)) {
            this._activeGroupId = this._windowToGroup.get(focusRoot) ?? null;
        } else {
            this._activeGroupId = null;
        }

        this._scheduleRefresh();
        this._scheduleGeometryUpdate();
    }

    private _onWindowCreated(win: Meta.Window | null): void {
        if (!this._enabled || !win)
            return;

        const actor = win.get_compositor_private();
        if (!actor) {
            const idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._pendingWindowIdles.delete(idleId);
                try {
                    this._handleNewWindow(win);
                } catch {
                    // Window may have been destroyed before idle ran
                }
                return GLib.SOURCE_REMOVE;
            });
            this._pendingWindowIdles.add(idleId);
            return;
        }

        this._handleNewWindow(win);
    }

    private _handleNewWindow(win: Meta.Window): void {
        if (!this._enabled || !this._isEligibleWindow(win))
            return;

        // Defer staging by one idle tick so extensions that convert normal windows
        // into DESKTOP/wallpaper layers during map finish mutating the window first.
        const idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._pendingWindowIdles.delete(idleId);
            try {
                if (!this._enabled || !this._isEligibleWindow(win))
                    return GLib.SOURCE_REMOVE;

                this._trackWindow(win);
                const groupId = this._assignInitialGroup(win);
                this._ensureWindowInStageArea(win);

                // If launched from Overview, defer stage switching until Overview finishes closing
                // so the newly opened app never briefly appears in the left dock
                if (Main.overview.visible) {
                    this._pendingOverviewWindow = win;
                    return GLib.SOURCE_REMOVE;
                }

                const ws = global.workspace_manager.get_active_workspace();
                const primary = Main.layoutManager.primaryIndex;
                if (ws && !win.minimized &&
                    this._isWindowOnWorkspaceAndPrimary(win, ws, primary) &&
                    groupId !== this._activeGroupId) {
                    this.activateGroup(groupId, win);
                    return GLib.SOURCE_REMOVE;
                }

                this._scheduleRefresh();
                this._scheduleGeometryUpdate();
            } catch {
                // Window may have been destroyed or turned into a background layer before idle ran
            }
            return GLib.SOURCE_REMOVE;
        });
        this._pendingWindowIdles.add(idleId);
    }

    private _onOverviewHidden(): void {
        if (!this._enabled || Main.overview.visible)
            return;

        const ws = global.workspace_manager.get_active_workspace();
        if (!ws)
            return;

        const primary = Main.layoutManager.primaryIndex;

        for (const actor of global.get_window_actors()) {
            const win = actor.meta_window;
            if (win && this._isEligibleWindow(win) && !this._windowToGroup.has(win)) {
                this._trackWindow(win);
                this._assignInitialGroup(win);
            }
        }

        const pending = this._pendingOverviewWindow;
        this._pendingOverviewWindow = null;

        const focusRoot = this._getRootWindow(global.display.get_focus_window());
        const focusValid = focusRoot !== null &&
            this._isEligibleWindow(focusRoot) &&
            !focusRoot.minimized &&
            this._isWindowOnWorkspaceAndPrimary(focusRoot, ws, primary);
        const pendingValid = pending !== null &&
            this._isEligibleWindow(pending) &&
            !pending.minimized &&
            this._isWindowOnWorkspaceAndPrimary(pending, ws, primary);

        let targetWin: Meta.Window | null = null;
        if (focusValid && this._windowToGroup.get(focusRoot) !== this._activeGroupId)
            targetWin = focusRoot;
        else if (pendingValid)
            targetWin = pending;
        else if (focusValid)
            targetWin = focusRoot;

        if (targetWin) {
            const groupId = this._windowToGroup.get(targetWin) ?? this._assignInitialGroup(targetWin);
            if (groupId !== this._activeGroupId) {
                this.activateGroup(groupId, targetWin);
                this._onChanged();
                return;
            }
        }

        this._scheduleRefresh();
        this._scheduleGeometryUpdate();
    }

    private _onFocusWindowChanged(): void {
        if (!this._enabled || this._isSwitching || Main.overview.visible)
            return;

        const focusRoot = this._getRootWindow(global.display.get_focus_window());
        if (!focusRoot || !this._isEligibleWindow(focusRoot))
            return;

        const ws = global.workspace_manager.get_active_workspace();
        if (!ws)
            return;

        const primary = Main.layoutManager.primaryIndex;
        if (!this._isWindowOnWorkspaceAndPrimary(focusRoot, ws, primary))
            return;

        if (!this._windowToGroup.has(focusRoot)) {
            this._trackWindow(focusRoot);
            this._assignInitialGroup(focusRoot);
        }

        const groupId = this._windowToGroup.get(focusRoot);
        if (groupId !== undefined && groupId !== this._activeGroupId) {
            this.activateGroup(groupId, focusRoot);
        } else {
            this._scheduleGeometryUpdate();
        }
    }

    private _trackWindow(win: Meta.Window): void {
        if (this._trackedWindows.has(win))
            return;

        this._trackedWindows.add(win);
        win.connectObject(
            'unmanaged', () => this._onWindowUnmanaged(win),
            'notify::minimized', () => this._onWindowMinimizedChanged(win),
            'notify::window-type', () => this._onWindowEligibilityChanged(win),
            'notify::skip-taskbar', () => this._onWindowEligibilityChanged(win),
            'notify::on-all-workspaces', () => this._onWindowEligibilityChanged(win),
            'position-changed', () => {
                if (this._activeDrag?.win === win)
                    this._onDraggedWindowMoved();
                this._scheduleGeometryUpdate();
            },
            'size-changed', () => this._scheduleGeometryUpdate(),
            'notify::maximized-horizontally', () => this._scheduleGeometryUpdate(),
            'notify::maximized-vertically', () => this._scheduleGeometryUpdate(),
            'workspace-changed', () => this._scheduleRefresh(),
            this
        );

        const actor = win.get_compositor_private() as Clutter.Actor | null;
        if (actor) {
            this._trackedActors.set(win, actor);
            actor.connectObject(
                'parent-set', () => this._onWindowEligibilityChanged(win),
                this
            );
        }
    }

    private _untrackWindow(win: Meta.Window): void {
        if (!this._trackedWindows.has(win))
            return;

        const actor = this._trackedActors.get(win);
        if (actor) {
            this._trackedActors.delete(win);
            try {
                actor.disconnectObject(this);
            } catch {
                // Actor may already be finalized
            }
        }

        try {
            win.disconnectObject(this);
        } catch {
            // Window may already be finalized
        }
        this._trackedWindows.delete(win);
    }

    private _onWindowEligibilityChanged(win: Meta.Window): void {
        if (!this._enabled || this._isEligibleWindow(win))
            return;

        this._evictWindow(win);
        this._scheduleRefresh();
        this._scheduleGeometryUpdate();
    }

    private _evictWindow(win: Meta.Window): void {
        if (this._activeDrag?.win === win)
            this._resetActiveDrag({animate: false});
        if (this._pendingOverviewWindow === win)
            this._pendingOverviewWindow = null;

        this._untrackWindow(win);
        this._managedMinimized.delete(win);

        const groupId = this._windowToGroup.get(win);
        this._windowToGroup.delete(win);

        if (groupId !== undefined) {
            const group = this._groups.get(groupId);
            if (group) {
                group.windows = group.windows.filter(w => w !== win);
                if (group.windows.length === 0) {
                    this._groups.delete(groupId);
                    this._stripOrder = this._stripOrder.filter(id => id !== groupId);
                    if (this._activeGroupId === groupId)
                        this._activeGroupId = null;
                }
            }
        }
    }

    private _onWindowUnmanaged(win: Meta.Window): void {
        this._evictWindow(win);
        this._scheduleRefresh();
        this._scheduleGeometryUpdate();
    }

    private _onWindowMinimizedChanged(win: Meta.Window): void {
        if (!this._enabled || this._isSwitching)
            return;

        const groupId = this._windowToGroup.get(win);
        if (groupId === undefined)
            return;

        if (win.minimized) {
            if (groupId === this._activeGroupId) {
                const group = this._groups.get(groupId);
                if (group && group.windows.length > 1) {
                    group.windows = group.windows.filter(w => w !== win);
                    const newGroupId = this._createGroup([win]);
                    this._windowToGroup.set(win, newGroupId);
                    this._placeInStripOrder(newGroupId, 0);
                } else if (group && group.windows.every(w => w.minimized)) {
                    this._placeInStripOrder(groupId, 0);
                    this._activeGroupId = null;
                }
            }
            this._scheduleRefresh();
            this._scheduleGeometryUpdate();
        } else {
            this._managedMinimized.delete(win);
            if (groupId !== this._activeGroupId && !Main.overview.visible)
                this.activateGroup(groupId, win);
            else
                this._scheduleRefresh();
        }
    }

    private _assignInitialGroup(win: Meta.Window): number {
        const existing = this._windowToGroup.get(win);
        if (existing !== undefined)
            return existing;

        const appKey = this._getAppKey(win);

        for (const group of this._groups.values()) {
            const first = group.windows[0];
            if (first && this._getAppKey(first) === appKey &&
                first.get_workspace() === win.get_workspace()) {
                group.windows.push(win);
                this._windowToGroup.set(win, group.id);
                return group.id;
            }
        }

        const groupId = this._createGroup([win]);
        this._windowToGroup.set(win, groupId);
        return groupId;
    }

    private _createGroup(windows: Meta.Window[]): number {
        const id = this._nextGroupId++;
        this._groups.set(id, {
            id,
            windows: [...windows],
            lastUsed: Date.now() - id,
        });
        return id;
    }

    private _getAppKey(win: Meta.Window): string {
        const app = this._windowTracker.get_window_app(win);
        if (app)
            return app.get_id();
        return win.get_wm_class() || `window-${win.get_id()}`;
    }

    private _getRootWindow(win: Meta.Window | null): Meta.Window | null {
        let cur = win;
        let depth = 0;
        while (cur && depth < 8) {
            const parent = cur.get_transient_for();
            if (!parent || parent === cur)
                break;
            cur = parent;
            depth++;
        }
        return cur;
    }

    private _isEligibleWindow(win: Meta.Window | null): win is Meta.Window {
        if (!win)
            return false;
        if (win.window_type !== Meta.WindowType.NORMAL)
            return false;
        if (win.skip_taskbar || win.is_skip_taskbar())
            return false;
        if (win.is_override_redirect())
            return false;
        if (win.get_transient_for())
            return false;
        if (win.is_attached_dialog())
            return false;
        if (win.is_always_on_all_workspaces())
            return false;

        const actor = win.get_compositor_private() as Meta.WindowActor | null;
        if (!actor)
            return false;

        // Live-wallpaper, desktop-icon, and overlay extensions often reparent their
        // renderer window out of the normal window stack (e.g. into _backgroundGroup).
        const parent = actor.get_parent();
        if (parent && parent !== global.window_group && parent !== global.top_window_group)
            return false;

        return true;
    }

    private _isWindowOnWorkspaceAndPrimary(
        win: Meta.Window,
        ws: Meta.Workspace,
        primaryIndex: number
    ): boolean {
        if (!win.get_compositor_private())
            return false;
        if (win.get_monitor() !== primaryIndex)
            return false;
        return win.is_on_all_workspaces() || win.get_workspace() === ws;
    }

    private _pruneInvalidWindows(): void {
        for (const [groupId, group] of Array.from(this._groups.entries())) {
            group.windows = group.windows.filter(w => {
                const valid = this._isEligibleWindow(w);
                if (!valid) {
                    if (this._activeDrag?.win === w)
                        this._resetActiveDrag({animate: false});
                    if (this._pendingOverviewWindow === w)
                        this._pendingOverviewWindow = null;
                    this._untrackWindow(w);
                    this._windowToGroup.delete(w);
                    this._managedMinimized.delete(w);
                }
                return valid;
            });

            if (group.windows.length === 0) {
                this._groups.delete(groupId);
                this._stripOrder = this._stripOrder.filter(id => id !== groupId);
                if (this._activeGroupId === groupId)
                    this._activeGroupId = null;
            }
        }
    }

    private _applySlotGeometry(win: Meta.Window, groupId: number): void {
        try {
            const rect = this._getSlotRect(groupId);
            if (!rect)
                return;

            const frame = win.get_frame_rect();
            let targetW = Math.max(1, rect.width);
            let targetH = Math.max(1, rect.height);
            let targetX = rect.x;
            let targetY = rect.y;

            if (frame.width > 0 && frame.height > 0) {
                const ratio = Math.min(rect.width / frame.width, rect.height / frame.height);
                targetW = Math.max(1, frame.width * ratio);
                targetH = Math.max(1, frame.height * ratio);
                targetX = rect.x + (rect.width - targetW) * 0.5;
                targetY = rect.y + (rect.height - targetH) * 0.5;
            }

            win.set_icon_geometry(new Mtk.Rectangle({
                x: Math.round(targetX),
                y: Math.round(targetY),
                width: Math.max(1, Math.round(targetW)),
                height: Math.max(1, Math.round(targetH)),
            }));
        } catch {
            // Safe fallback if window is being destroyed
        }
    }

    private _restoreManagedWindows(): void {
        for (const win of this._managedMinimized) {
            try {
                if (win.get_compositor_private()) {
                    win.set_icon_geometry(null);
                    if (win.minimized)
                        win.unminimize();
                }
            } catch {
                // Ignore windows already gone
            }
        }
    }

    private _beginSwitchGuard(): void {
        this._isSwitching = true;
        if (this._switchGuardId) {
            GLib.Source.remove(this._switchGuardId);
            this._switchGuardId = 0;
        }
        this._switchGuardId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SWITCH_GUARD_MS, () => {
            this._switchGuardId = 0;
            this._isSwitching = false;
            this._scheduleRefresh();
            this._scheduleGeometryUpdate();
            return GLib.SOURCE_REMOVE;
        });
    }

    private _scheduleRefresh(): void {
        if (this._refreshIdleId)
            return;
        this._refreshIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._refreshIdleId = 0;
            if (this._enabled)
                this._onChanged();
            return GLib.SOURCE_REMOVE;
        });
    }

    private _scheduleGeometryUpdate(): void {
        if (this._geometryIdleId)
            return;
        this._geometryIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._geometryIdleId = 0;
            if (this._enabled)
                this._onGeometryChanged();
            return GLib.SOURCE_REMOVE;
        });
    }

    private _clearTimers(): void {
        if (this._switchGuardId) {
            GLib.Source.remove(this._switchGuardId);
            this._switchGuardId = 0;
        }
        if (this._refreshIdleId) {
            GLib.Source.remove(this._refreshIdleId);
            this._refreshIdleId = 0;
        }
        if (this._geometryIdleId) {
            GLib.Source.remove(this._geometryIdleId);
            this._geometryIdleId = 0;
        }
        for (const id of this._pendingWindowIdles)
            GLib.Source.remove(id);
        this._pendingWindowIdles.clear();
    }

    private _getScaleFactor(): number {
        return St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
    }
}
