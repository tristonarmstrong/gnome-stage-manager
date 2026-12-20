// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import type Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {MOTION, easeEffect, easeSpring, isReducedMotion} from './motion.js';
import {RoundedClipEffect} from './roundedClipEffect.js';
import type {DropPoint, SlotRect, StageGroup, WindowDragState} from './stageModel.js';

const MAX_VISIBLE_GROUPS = 5;
const MAX_THUMB_WIDTH = 164;
const MAX_THUMB_HEIGHT = 106;
const MIN_THUMB_WIDTH = 96;
const MIN_THUMB_HEIGHT = 64;
const STRIP_ZONE_WIDTH = 200;
const HOTZONE_WIDTH = 8;
const REST_TILT_DEG = 18;
const HOVER_TILT_DEG = 3;
const HIDE_DELAY_MS = 220;
const DRAG_GROW_START_X = 165;
const DRAG_GROW_END_X = 440;
const CARD_CORNER_RADIUS = 10;
const STRIP_CARD_SPACING = 14;
const CARD_STAGGER_MS = 26;

interface StageCardDragSource {
    readonly isStageManagerCard: true;
    readonly groupId: number;
    readonly startScale: number;
    getDragActor: () => Clutter.Actor;
}

interface DropTargetDelegate {
    handleDragOver: (
        source: unknown,
        actor: Clutter.Actor,
        x: number,
        y: number,
        time: number
    ) => DND.DragMotionResult;
    acceptDrop: (
        source: unknown,
        actor: Clutter.Actor,
        x: number,
        y: number,
        time: number
    ) => boolean;
}

interface CardEntry {
    groupId: number;
    card: St.Widget;
    signature: string;
}

function isStageCardDragSource(source: unknown): source is StageCardDragSource {
    return typeof source === 'object' &&
        source !== null &&
        (source as Partial<StageCardDragSource>).isStageManagerCard === true &&
        typeof (source as Partial<StageCardDragSource>).groupId === 'number';
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function smoothstep(t: number): number {
    const c = clamp(t, 0, 1);
    return c * c * (3 - 2 * c);
}

export interface StripViewCallbacks {
    onActivateGroup: (groupId: number) => void;
    onMergeGroup: (groupId: number, dropPoint?: DropPoint) => void;
    onReorderGroup: (groupId: number, targetIndex: number) => void;
}

/**
 * Renders the macOS Stage Manager-style left thumbnail strip with
 * GPU-rounded live Clutter.Clone previews, 3D tilt, hover-to-reveal auto-hide,
 * dynamic card parting/reordering inside the dock, and full 1:1 drag expansion onto the stage.
 */
export class StripView {
    private readonly _onActivateGroup: (groupId: number) => void;
    private readonly _onMergeGroup: (groupId: number, dropPoint?: DropPoint) => void;
    private readonly _onReorderGroup: (groupId: number, targetIndex: number) => void;

    private _enabled = false;
    private _isOverlapped = false;
    private _pointerInZone = false;
    private _stripShown = false;
    private _isCardDragging = false;
    private _windowDragReveal = false;
    private _hideTimeoutId = 0;

    private _draggedCardGroupId: number | null = null;
    private _activeDragActor: Clutter.Actor | null = null;
    private _activeDragCardPreview: Clutter.Actor | null = null;
    private _activeDragFullPreview: Clutter.Actor | null = null;
    private _activeDragInitialScale = 0.25;
    private _droppedInStrip = false;
    private _cardReorderTargetIndex: number | null = null;
    private _windowDragInsertIndex: number | null = null;

    private readonly _cardMap = new Map<number, CardEntry>();
    private _orderedGroupIds: number[] = [];
    private _groupCount = 0;

    private readonly _windowTracker: Shell.WindowTracker;
    private _strip: St.BoxLayout | null = null;
    private _hotZone: St.Widget | null = null;
    private _stageDropTarget: St.Widget | null = null;
    private _stripDropZone: St.Widget | null = null;
    private _dragMonitor: DND.DragMonitor | null = null;

    constructor({onActivateGroup, onMergeGroup, onReorderGroup}: StripViewCallbacks) {
        this._onActivateGroup = onActivateGroup;
        this._onMergeGroup = onMergeGroup;
        this._onReorderGroup = onReorderGroup;
        this._windowTracker = Shell.WindowTracker.get_default();
    }

    enable(): void {
        if (this._enabled)
            return;

        this._enabled = true;

        this._strip = new St.BoxLayout({
            style_class: 'stage-manager-strip',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            track_hover: true,
            visible: false,
            opacity: 0,
        });

        this._hotZone = new St.Widget({
            style_class: 'stage-manager-hotzone',
            reactive: true,
            track_hover: true,
            visible: true,
        });

        this._createStageDropTarget();
        this._createStripDropZone();

        Main.layoutManager.addChrome(this._hotZone);
        if (this._stageDropTarget)
            Main.layoutManager.addChrome(this._stageDropTarget);
        if (this._stripDropZone)
            Main.layoutManager.addChrome(this._stripDropZone);
        Main.layoutManager.addChrome(this._strip);

        // Allow dropping a dragged card directly onto the strip (as well as the full-height strip zone)
        this._strip._delegate = this._createStripReorderDelegate();

        this._strip.connectObject(
            'notify::hover', () => this._onPointerHoverChanged(),
            this
        );
        this._hotZone.connectObject(
            'notify::hover', () => this._onPointerHoverChanged(),
            this
        );

        Main.overview.connectObject(
            'showing', () => {
                this._hideDragDropTargetsImmediate();
                this._resetCardShifts(false);
                this._updateVisibility(false);
            },
            'hidden', () => this._updateVisibility(true),
            this
        );

        global.display.connectObject(
            'in-fullscreen-changed', () => this._updateVisibility(false),
            this
        );

        Main.layoutManager.connectObject(
            'monitors-changed', () => this._layoutActors(),
            this
        );

        this._layoutActors();
    }

    disable(): void {
        if (!this._enabled)
            return;

        this._enabled = false;
        this._clearHideTimer();
        this._removeDragMonitor();

        Main.overview.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        global.display.disconnectObject(this);

        this._clearCards();

        if (this._strip) {
            this._strip.disconnectObject(this);
            Main.layoutManager.removeChrome(this._strip);
            this._strip.destroy();
            this._strip = null;
        }

        if (this._stripDropZone) {
            Main.layoutManager.removeChrome(this._stripDropZone);
            this._stripDropZone.destroy();
            this._stripDropZone = null;
        }

        if (this._stageDropTarget) {
            Main.layoutManager.removeChrome(this._stageDropTarget);
            this._stageDropTarget.destroy();
            this._stageDropTarget = null;
        }

        if (this._hotZone) {
            this._hotZone.disconnectObject(this);
            Main.layoutManager.removeChrome(this._hotZone);
            this._hotZone.destroy();
            this._hotZone = null;
        }

        this._stripShown = false;
        this._isOverlapped = false;
        this._pointerInZone = false;
        this._isCardDragging = false;
        this._windowDragReveal = false;
        this._draggedCardGroupId = null;
        this._activeDragActor = null;
        this._activeDragCardPreview = null;
        this._activeDragFullPreview = null;
        this._droppedInStrip = false;
        this._cardReorderTargetIndex = null;
        this._windowDragInsertIndex = null;
    }

    /**
     * Incrementally reconciles strip cards from the current inactive stage groups.
     * Existing unchanged cards stay mounted so they never flicker when another app is docked.
     */
    setGroups(groups: StageGroup[]): void {
        if (!this._enabled || !this._strip)
            return;

        const visibleGroups = groups.slice(0, MAX_VISIBLE_GROUPS);

        // If every visible card already matches our current strip order & signatures
        // (e.g., right after a synchronous in-strip reorder), avoid stomping active landing transitions
        const isIdentical =
            visibleGroups.length === this._orderedGroupIds.length &&
            visibleGroups.every((group, idx) => {
                const existing = this._cardMap.get(group.id);
                const signature = group.windows.map(w => w.get_id()).join(',');
                return this._orderedGroupIds[idx] === group.id &&
                    existing !== undefined &&
                    existing.signature === signature &&
                    existing.card.get_parent() === this._strip;
            });

        if (isIdentical) {
            this._groupCount = this._cardMap.size;
            this._layoutActors();
            this._updateVisibility(true);
            return;
        }

        this._resetCardShifts(false);

        const nextIds = new Set(visibleGroups.map(g => g.id));

        for (const [groupId, entry] of Array.from(this._cardMap.entries())) {
            if (!nextIds.has(groupId)) {
                entry.card.destroy();
                this._cardMap.delete(groupId);
            }
        }

        const orderedIds: number[] = [];

        visibleGroups.forEach((group, index) => {
            const signature = group.windows.map(w => w.get_id()).join(',');
            const existing = this._cardMap.get(group.id);

            if (existing && existing.signature === signature && existing.card.get_parent() === this._strip) {
                this._strip?.set_child_at_index(existing.card, index);
                existing.card.translation_y = 0;
                orderedIds.push(group.id);
                return;
            }

            if (existing) {
                existing.card.destroy();
                this._cardMap.delete(group.id);
            }

            const card = this._buildGroupCard(group);
            if (!card)
                return;

            this._cardMap.set(group.id, {groupId: group.id, card, signature});
            this._strip?.insert_child_at_index(card, index);
            orderedIds.push(group.id);

            if (this._stripShown) {
                const scale = this._getScaleFactor();
                card.opacity = 0;
                if (!isReducedMotion()) {
                    card.set_scale(0.84, 0.84);
                    card.translation_x = -Math.round(18 * scale);
                }
                easeSpring(card, MOTION.SPRING, {
                    scale_x: 1.0,
                    scale_y: 1.0,
                    translation_x: 0,
                    opacity: 255,
                    opacityDuration: 150,
                });
            }
        });

        this._orderedGroupIds = orderedIds;
        this._groupCount = this._cardMap.size;
        this._layoutActors();
        this._updateVisibility(true);
    }

    /**
     * Evaluates whether any active stage window overlaps the left strip zone
     * and slides the strip out of the way if needed.
     */
    updateOverlap(activeWindows: Meta.Window[]): void {
        if (!this._enabled || !this._strip)
            return;

        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        const scale = this._getScaleFactor();
        const zoneRightEdge = monitor.x + STRIP_ZONE_WIDTH * scale;

        let overlapped = false;
        for (const win of activeWindows) {
            if (win.minimized)
                continue;
            if (win.is_maximized() || win.maximized_horizontally) {
                overlapped = true;
                break;
            }
            const rect = win.get_frame_rect();
            if (rect.x < zoneRightEdge) {
                overlapped = true;
                break;
            }
        }

        if (this._isOverlapped !== overlapped) {
            this._isOverlapped = overlapped;
            this._updateVisibility(true);
        }
    }

    /**
     * Dynamically reveals the strip and parts docked cards around the cursor
     * while the user drags a live window toward/through the left strip.
     */
    updateWindowDrag(state: WindowDragState): void {
        if (!this._enabled)
            return;

        if (this._windowDragReveal !== state.revealStrip) {
            this._windowDragReveal = state.revealStrip;
            this._updateVisibility(true);
        }

        if (state.active && state.inParkZone) {
            const insertIdx = this._computeInsertIndex(state.pointerY);
            if (insertIdx !== this._windowDragInsertIndex) {
                this._windowDragInsertIndex = insertIdx;
                this._applyWindowInsertShift(insertIdx);
            }
        } else if (this._windowDragInsertIndex !== null) {
            this._windowDragInsertIndex = null;
            this._resetCardShifts(true);
        }
    }

    getWindowDragInsertIndex(): number | undefined {
        return this._windowDragInsertIndex ?? undefined;
    }

    /**
     * Returns an on-screen rectangle for a group's card so Mutter's
     * minimize/unminimize animation targets the left strip.
     */
    getSlotRect(groupId: number): SlotRect | null {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return null;

        const scale = this._getScaleFactor();
        const entry = this._cardMap.get(groupId);
        if (entry && entry.card.get_stage()) {
            const [x, y] = entry.card.get_transformed_position();
            const [width, height] = entry.card.get_transformed_size();
            if (width > 10 && height > 10)
                return {x, y, width, height};
        }

        return {
            x: monitor.x + 14 * scale,
            y: monitor.y + monitor.height * 0.35,
            width: MAX_THUMB_WIDTH * scale,
            height: MAX_THUMB_HEIGHT * scale,
        };
    }

    /**
     * Transparent hit-target covering the stage area during a card drag.
     */
    private _createStageDropTarget(): void {
        this._stageDropTarget = new St.Widget({
            reactive: false,
            visible: false,
        });

        const dropDelegate: DropTargetDelegate = {
            handleDragOver: source => {
                if (!isStageCardDragSource(source))
                    return DND.DragMotionResult.CONTINUE;
                return DND.DragMotionResult.COPY_DROP;
            },
            acceptDrop: (source, dragActor, dropX, dropY) => {
                if (!isStageCardDragSource(source) || !this._stageDropTarget)
                    return false;

                let dropPoint: DropPoint;
                if (dragActor && dragActor.width > 1 && dragActor.height > 1) {
                    const visualW = dragActor.width * dragActor.scale_x;
                    const visualH = dragActor.height * dragActor.scale_y;
                    dropPoint = {
                        x: dragActor.x + dragActor.translation_x + visualW * 0.5,
                        y: dragActor.y + dragActor.translation_y + visualH * 0.5,
                        scale: dragActor.scale_x,
                        tiltDeg: dragActor.rotation_angle_y,
                    };
                } else {
                    const [targetX, targetY] = this._stageDropTarget.get_transformed_position();
                    dropPoint = {
                        x: targetX + dropX,
                        y: targetY + dropY,
                        scale: 1.0,
                        tiltDeg: 0,
                    };
                }

                this._onMergeGroup(source.groupId, dropPoint);
                return true;
            },
        };

        this._stageDropTarget._delegate = dropDelegate;
    }

    /**
     * Transparent full-height hit-target covering the left strip column during a card drag
     * so dragging a docked card above/below/between other docked cards reorders cleanly.
     */
    private _createStripDropZone(): void {
        this._stripDropZone = new St.Widget({
            reactive: false,
            visible: false,
        });
        this._stripDropZone._delegate = this._createStripReorderDelegate();
    }

    private _createStripReorderDelegate(): DropTargetDelegate {
        return {
            handleDragOver: source => {
                if (!isStageCardDragSource(source))
                    return DND.DragMotionResult.CONTINUE;
                return DND.DragMotionResult.MOVE_DROP;
            },
            acceptDrop: (source, dragActor) => {
                if (!isStageCardDragSource(source) || !this._strip)
                    return false;

                const draggedEntry = this._cardMap.get(source.groupId);
                const fromIdx = this._orderedGroupIds.indexOf(source.groupId);
                const targetIdx = this._cardReorderTargetIndex ?? fromIdx;

                // Capture the release position before DND destroys dragActor
                const dropX = dragActor ? dragActor.x + dragActor.translation_x : null;
                const dropY = dragActor ? dragActor.y + dragActor.translation_y : null;

                // Compute the unshifted destination coordinates before mutating child order
                let targetSlotX: number | null = null;
                let targetSlotY: number | null = null;
                const targetGroupId = this._orderedGroupIds[targetIdx];
                const targetRefEntry = targetGroupId !== undefined ? this._cardMap.get(targetGroupId) : undefined;
                if (targetRefEntry && targetRefEntry.card.get_stage()) {
                    const [rx, ry] = targetRefEntry.card.get_transformed_position();
                    targetSlotX = rx - targetRefEntry.card.translation_x;
                    targetSlotY = ry - targetRefEntry.card.translation_y;
                }

                // Reorder strip children and clear sibling shifts in the SAME frame
                // so sibling cards never flash back to their old slot for 1 frame
                if (draggedEntry && draggedEntry.card.get_parent() === this._strip && fromIdx !== -1) {
                    const clampedTarget = clamp(targetIdx, 0, this._orderedGroupIds.length - 1);
                    if (clampedTarget !== fromIdx) {
                        this._strip.set_child_at_index(draggedEntry.card, clampedTarget);
                        const nextOrder = this._orderedGroupIds.filter(id => id !== source.groupId);
                        nextOrder.splice(clampedTarget, 0, source.groupId);
                        this._orderedGroupIds = nextOrder;
                    }

                    for (const [id, entry] of this._cardMap.entries()) {
                        if (id === source.groupId || !entry.card.get_stage())
                            continue;
                        entry.card.remove_transition('translation-y');
                        entry.card.translation_y = 0;
                    }

                    // Show the landed card immediately at the release position (zero vanish flash)
                    // and spring it cleanly into its final slot
                    draggedEntry.card.remove_all_transitions();
                    draggedEntry.card.opacity = 255;
                    draggedEntry.card.set_scale(1.0, 1.0);

                    if (dropX !== null && dropY !== null && targetSlotX !== null && targetSlotY !== null) {
                        const dx = clamp(Math.round(dropX - targetSlotX), -160, 160);
                        const dy = clamp(Math.round(dropY - targetSlotY), -240, 240);
                        draggedEntry.card.set_translation(dx, dy, 0);
                        easeSpring(draggedEntry.card, MOTION.SPRING, {
                            translation_x: 0,
                            translation_y: 0,
                            duration: 240,
                        });
                    } else {
                        draggedEntry.card.set_translation(0, 0, 0);
                    }
                } else {
                    this._resetCardShifts(false);
                }

                this._droppedInStrip = true;
                if (targetIdx !== fromIdx)
                    this._onReorderGroup(source.groupId, targetIdx);
                return true;
            },
        };
    }

    private _buildGroupCard(group: StageGroup): St.Widget | null {
        const primaryWin = group.windows[group.windows.length - 1];
        if (!primaryWin)
            return null;

        const scale = this._getScaleFactor();
        const maxW = Math.round(MAX_THUMB_WIDTH * scale);
        const maxH = Math.round(MAX_THUMB_HEIGHT * scale);
        const cornerRadius = Math.round(CARD_CORNER_RADIUS * scale);
        const borderWidth = Math.max(1, Math.round(scale));
        const isMulti = group.windows.length > 1;

        const app = this._windowTracker.get_window_app(primaryWin);
        const appName = app ? app.get_name() : (primaryWin.title || 'App');

        const frontResult = this._createRoundedThumbnail(
            primaryWin,
            isMulti ? Math.round(maxW * 0.9) : maxW,
            isMulti ? Math.round(maxH * 0.9) : maxH,
            cornerRadius,
            borderWidth
        );
        const frontThumb = frontResult?.actor ?? null;
        const frontClipEffect = frontResult?.effect ?? null;

        const cardW = isMulti
            ? maxW
            : clamp(
                frontThumb ? frontThumb.width : maxW,
                Math.round(MIN_THUMB_WIDTH * scale),
                maxW
            );
        const cardH = isMulti
            ? maxH
            : clamp(
                frontThumb ? frontThumb.height : maxH,
                Math.round(MIN_THUMB_HEIGHT * scale),
                maxH
            );

        const cardRoot = new St.BoxLayout({
            style_class: 'stage-manager-card',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.START,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });

        const tiltContainer = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: cardW,
            height: cardH,
            pivot_point: new Graphene.Point({x: 0.0, y: 0.5}),
            rotation_angle_y: REST_TILT_DEG,
        });

        const thumbButton = new St.Button({
            style_class: isMulti ? 'stage-manager-thumb-stack' : 'stage-manager-thumb-frame',
            width: cardW,
            height: cardH,
            reactive: true,
            can_focus: false,
        });

        const stageW = cardW;
        const stageH = cardH;
        const previewStage = new St.Widget({
            width: stageW,
            height: stageH,
        });

        let backClipEffect: RoundedClipEffect | null = null;
        if (isMulti) {
            const backWin = group.windows[group.windows.length - 2];
            if (backWin) {
                const backResult = this._createRoundedThumbnail(
                    backWin,
                    Math.round(maxW * 0.82),
                    Math.round(maxH * 0.82),
                    cornerRadius,
                    borderWidth
                );
                if (backResult) {
                    const backX = Math.round(stageW - backResult.actor.width);
                    const backY = 0;
                    backClipEffect = backResult.effect;
                    this._addDualShadow(
                        previewStage,
                        backX,
                        backY,
                        backResult.actor.width,
                        backResult.actor.height,
                        scale,
                        180
                    );
                    backResult.actor.set_position(backX, backY);
                    backResult.actor.opacity = 215;
                    previewStage.add_child(backResult.actor);
                }
            }
        }

        if (frontThumb) {
            const posX = isMulti ? 0 : Math.round((stageW - frontThumb.width) * 0.5);
            const posY = isMulti ? Math.round(stageH - frontThumb.height) : Math.round((stageH - frontThumb.height) * 0.5);
            this._addDualShadow(
                previewStage,
                posX,
                posY,
                frontThumb.width,
                frontThumb.height,
                scale
            );
            frontThumb.set_position(posX, posY);
            previewStage.add_child(frontThumb);
        }

        thumbButton.set_child(previewStage);
        thumbButton.connect('clicked', () => {
            if (this._isCardDragging)
                return;

            const event = Clutter.get_current_event();
            const mods = event ? event.get_state() : 0;
            const shiftPressed = (mods & Clutter.ModifierType.SHIFT_MASK) !== 0;

            if (shiftPressed)
                this._onMergeGroup(group.id);
            else
                this._onActivateGroup(group.id);
        });

        const frameRect = primaryWin.get_frame_rect();
        const realW = frameRect.width > 0 ? frameRect.width : cardW;
        const realH = frameRect.height > 0 ? frameRect.height : cardH;
        const thumbW = frontThumb ? frontThumb.width : cardW;
        const thumbH = frontThumb ? frontThumb.height : cardH;
        const startScale = clamp(Math.min(thumbW / realW, thumbH / realH), 0.08, 1.0);

        const dragSource: StageCardDragSource = {
            isStageManagerCard: true,
            groupId: group.id,
            startScale,
            getDragActor: () => this._createFullSizeDragActor(
                primaryWin,
                app,
                thumbButton,
                cardW,
                cardH,
                cornerRadius,
                borderWidth,
                startScale,
                scale
            ),
        };
        thumbButton._delegate = dragSource;

        const draggable = DND.makeDraggable(thumbButton, {
            restoreOnSuccess: false,
            dragActorOpacity: 250,
        });
        draggable.connect('drag-begin', () => this._onCardDragBegin(group.id, cardRoot, tiltContainer));
        draggable.connect('drag-cancelled', () => this._onCardDragCancelled(cardRoot));
        draggable.connect('drag-end', () => this._onCardDragEnd(cardRoot));

        tiltContainer.add_child(thumbButton);

        if (app) {
            const badge = new St.Bin({
                style_class: 'stage-manager-app-badge',
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.END,
                x_expand: true,
                y_expand: true,
                translation_x: 6 * scale,
                translation_y: -6 * scale,
                child: app.create_icon_texture(22),
            });
            Shell.util_set_hidden_from_pick(badge, true);
            tiltContainer.add_child(badge);
        }

        if (isMulti) {
            const countLabel = new St.Label({
                style_class: 'stage-manager-count-pill',
                text: `${group.windows.length}`,
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.START,
                x_expand: true,
                y_expand: true,
            });
            Shell.util_set_hidden_from_pick(countLabel, true);
            tiltContainer.add_child(countLabel);
        }

        const mergeBtn = new St.Button({
            style_class: 'stage-manager-merge-btn',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
            x_expand: true,
            y_expand: true,
            reactive: true,
            can_focus: false,
            opacity: 0,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
            scale_x: 0.72,
            scale_y: 0.72,
            child: new St.Icon({
                icon_name: 'list-add-symbolic',
                icon_size: 13,
            }),
        });
        mergeBtn.connect('clicked', () => {
            this._onMergeGroup(group.id);
        });
        tiltContainer.add_child(mergeBtn);

        cardRoot.add_child(tiltContainer);

        const titleLabel = new St.Label({
            style_class: 'stage-manager-card-label',
            text: appName,
            x_align: Clutter.ActorAlign.CENTER,
        });
        titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        cardRoot.add_child(titleLabel);

        thumbButton.connect('button-press-event', (_actor, event) => {
            if (event.get_button() === 1 && !this._isCardDragging) {
                easeEffect(tiltContainer, {
                    scale_x: 0.97,
                    scale_y: 0.97,
                    translation_x: 3 * scale,
                    translation_y: 0,
                    duration: 85,
                });
            }
            return Clutter.EVENT_PROPAGATE;
        });

        thumbButton.connect('button-release-event', (_actor, event) => {
            if (event.get_button() === 1 && !this._isCardDragging) {
                if (cardRoot.hover) {
                    easeSpring(tiltContainer, MOTION.POP, {
                        rotation_angle_y: HOVER_TILT_DEG,
                        scale_x: 1.06,
                        scale_y: 1.06,
                        translation_x: 8 * scale,
                        translation_y: -1 * scale,
                    });
                } else {
                    easeSpring(tiltContainer, MOTION.SETTLE, {
                        rotation_angle_y: REST_TILT_DEG,
                        scale_x: 1.0,
                        scale_y: 1.0,
                        translation_x: 0,
                        translation_y: 0,
                    });
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });

        cardRoot.connect('notify::hover', () => {
            const hovered = cardRoot.hover && !this._isCardDragging;
            const rimAlpha = hovered ? 0.5 : 0.24;
            if (frontClipEffect)
                frontClipEffect.borderAlpha = rimAlpha;
            if (backClipEffect)
                backClipEffect.borderAlpha = hovered ? 0.36 : 0.2;

            if (hovered) {
                easeSpring(tiltContainer, MOTION.POP, {
                    rotation_angle_y: HOVER_TILT_DEG,
                    scale_x: 1.06,
                    scale_y: 1.06,
                    translation_x: 8 * scale,
                    translation_y: -1 * scale,
                });
                easeSpring(mergeBtn, MOTION.POP, {
                    scale_x: 1.0,
                    scale_y: 1.0,
                    opacity: 255,
                    opacityDuration: 110,
                });
            } else {
                easeSpring(tiltContainer, MOTION.SETTLE, {
                    rotation_angle_y: REST_TILT_DEG,
                    scale_x: 1.0,
                    scale_y: 1.0,
                    translation_x: 0,
                    translation_y: 0,
                });
                easeEffect(mergeBtn, {
                    scale_x: 0.72,
                    scale_y: 0.72,
                    opacity: 0,
                    duration: 110,
                });
            }
        });

        return cardRoot;
    }

    /**
     * Creates a dual-layer drag preview with top-left pivot (0, 0) matching GNOME DND's snap-back origin:
     * - Inside the left strip (t ≈ 0), displays a card-sized GPU-rounded thumbnail + app badge (tiny FBO,
     *   zero corner clipping, pixel-matched to the hovered card so there is no jump on pickup).
     * - As the user drags out onto the stage (t → 1), cross-fades smoothly into a native 1:1 full-size
     *   window clone (no offscreen FBO so Clutter never clips it near monitor edges).
     */
    private _createFullSizeDragActor(
        metaWindow: Meta.Window,
        app: Shell.App | null,
        sourceButton: St.Widget,
        cardW: number,
        cardH: number,
        cornerRadius: number,
        borderWidth: number,
        startScale: number,
        scale: number
    ): Clutter.Actor {
        const frameRect = metaWindow.get_frame_rect();
        const fullW = Math.max(1, frameRect.width || Math.round(MAX_THUMB_WIDTH * scale));
        const fullH = Math.max(1, frameRect.height || Math.round(MAX_THUMB_HEIGHT * scale));

        const [srcX, srcY] = sourceButton.get_transformed_position();
        const [srcW, srcH] = sourceButton.get_transformed_size();
        const initialScale = srcW > 10 && srcH > 10
            ? clamp(Math.min(srcW / fullW, srcH / fullH), 0.08, 1.0)
            : startScale;

        this._activeDragInitialScale = initialScale;

        const container = new St.Widget({
            style_class: 'stage-manager-drag-window',
            x: Math.round(srcX),
            y: Math.round(srcY),
            width: fullW,
            height: fullH,
            pivot_point: new Graphene.Point({x: 0.0, y: 0.0}),
            scale_x: initialScale,
            scale_y: initialScale,
            rotation_angle_y: 0,
        });

        // Native 1:1 window clone (fades in smoothly as user pulls card onto the stage)
        const fullThumb = this._createCroppedClone(metaWindow, fullW, fullH);
        if (fullThumb) {
            fullThumb.set_position(0, 0);
            fullThumb.opacity = 0;
            container.add_child(fullThumb);
        }

        // Card-sized rounded preview with crisp rim & app badge (visible while dragging inside strip)
        const cardThumbResult = this._createRoundedThumbnail(
            metaWindow,
            cardW,
            cardH,
            cornerRadius,
            borderWidth
        );
        let cardLayer: Clutter.Actor | null = null;
        if (cardThumbResult) {
            cardThumbResult.effect.borderAlpha = 0.5;
            const thumbW = Math.max(1, cardThumbResult.actor.width);
            const thumbH = Math.max(1, cardThumbResult.actor.height);

            const layer = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                x: 0,
                y: 0,
                width: thumbW,
                height: thumbH,
                pivot_point: new Graphene.Point({x: 0.0, y: 0.0}),
                scale_x: fullW / thumbW,
                scale_y: fullH / thumbH,
            });
            layer.add_child(cardThumbResult.actor);

            if (app) {
                const badge = new St.Bin({
                    style_class: 'stage-manager-app-badge',
                    x_align: Clutter.ActorAlign.START,
                    y_align: Clutter.ActorAlign.END,
                    x_expand: true,
                    y_expand: true,
                    translation_x: 6 * scale,
                    translation_y: -6 * scale,
                    child: app.create_icon_texture(22),
                });
                Shell.util_set_hidden_from_pick(badge, true);
                layer.add_child(badge);
            }

            Shell.util_set_hidden_from_pick(layer, true);
            container.add_child(layer);
            cardLayer = layer;
        } else if (fullThumb) {
            fullThumb.opacity = 255;
        }

        this._activeDragActor = container;
        this._activeDragFullPreview = fullThumb;
        this._activeDragCardPreview = cardLayer;
        return container;
    }

    private _onCardDragBegin(groupId: number, cardRoot: St.Widget, tiltContainer: St.Widget): void {
        if (!this._enabled)
            return;

        this._isCardDragging = true;
        this._droppedInStrip = false;
        this._draggedCardGroupId = groupId;
        this._cardReorderTargetIndex = this._orderedGroupIds.indexOf(groupId);
        this._clearHideTimer();

        if (tiltContainer.get_stage()) {
            easeEffect(tiltContainer, {
                rotation_angle_y: REST_TILT_DEG,
                scale_x: 1.0,
                scale_y: 1.0,
                translation_x: 0,
                translation_y: 0,
                duration: 120,
            });
        }

        if (cardRoot.get_stage()) {
            cardRoot.remove_transition('opacity');
            cardRoot.opacity = 0;
            cardRoot.set_scale(0.92, 0.92);
        }

        this._layoutActors();
        if (this._stageDropTarget) {
            this._stageDropTarget.reactive = true;
            this._stageDropTarget.visible = true;
        }
        if (this._stripDropZone) {
            this._stripDropZone.reactive = true;
            this._stripDropZone.visible = true;
        }

        this._installDragMonitor();
        this._updateVisibility(false);
    }

    private _onCardDragCancelled(cardRoot: St.Widget): void {
        // Spring translation back to 0 so DND's snap-back lands cleanly on the source card
        if (this._activeDragActor && this._activeDragActor.get_stage()) {
            easeSpring(this._activeDragActor, MOTION.SPRING, {
                translation_x: 0,
                translation_y: 0,
                duration: 280,
            });
        }
        this._onCardDragEnd(cardRoot);
    }

    private _onCardDragEnd(cardRoot: St.Widget): void {
        if (!this._isCardDragging)
            return;

        const droppedInStrip = this._droppedInStrip;
        this._isCardDragging = false;
        this._droppedInStrip = false;
        this._draggedCardGroupId = null;
        this._activeDragActor = null;
        this._activeDragCardPreview = null;
        this._activeDragFullPreview = null;
        this._cardReorderTargetIndex = null;
        this._removeDragMonitor();
        this._hideDragDropTargetsImmediate();

        if (!droppedInStrip) {
            this._resetCardShifts(true);

            if (cardRoot.get_stage()) {
                easeSpring(cardRoot, MOTION.POP, {
                    scale_x: 1.0,
                    scale_y: 1.0,
                    opacity: 255,
                    opacityDuration: 130,
                });
            }
        }

        this._updateVisibility(true);
    }

    private _hideDragDropTargetsImmediate(): void {
        if (this._stageDropTarget) {
            this._stageDropTarget.reactive = false;
            this._stageDropTarget.visible = false;
        }
        if (this._stripDropZone) {
            this._stripDropZone.reactive = false;
            this._stripDropZone.visible = false;
        }
    }

    /**
     * Handles both strip-internal card reordering (dynamically shifting sibling cards apart)
     * and pulling a card out onto the stage (smoothly expanding to exact 1:1 full window size).
     */
    private _installDragMonitor(): void {
        this._removeDragMonitor();

        this._dragMonitor = {
            dragMotion: dragEvent => {
                const monitor = Main.layoutManager.primaryMonitor;
                const dragActor = dragEvent.dragActor;
                if (!monitor || !dragActor || !isStageCardDragSource(dragEvent.source))
                    return DND.DragMotionResult.CONTINUE;

                this._activeDragActor = dragActor;

                const scale = this._getScaleFactor();
                const stripRight = monitor.x + Math.round(STRIP_ZONE_WIDTH * scale);
                const startX = monitor.x + Math.round(DRAG_GROW_START_X * scale);
                const endX = monitor.x + Math.round(DRAG_GROW_END_X * scale);
                const t = smoothstep((dragEvent.x - startX) / Math.max(1, endX - startX));

                const baseScale = this._activeDragInitialScale || dragEvent.source.startScale;
                const targetScale = baseScale + t * (1.0 - baseScale);
                dragActor.set_scale(targetScale, targetScale);
                dragActor.rotation_angle_y = 0;

                // Cross-fade from rounded card preview (in strip) to native 1:1 window clone (on stage)
                if (this._activeDragCardPreview && this._activeDragFullPreview) {
                    const fade = clamp((t - 0.02) / 0.2, 0, 1);
                    this._activeDragFullPreview.opacity = Math.round(fade * 255);
                    this._activeDragCardPreview.opacity = Math.round((1 - fade) * 255);
                }

                // Keep the growing preview centered cleanly underneath the pointer
                if (t > 0.001) {
                    const visualW = dragActor.width * targetScale;
                    const visualH = dragActor.height * targetScale;
                    const desiredLeft = dragEvent.x - visualW * 0.5;
                    const desiredTop = dragEvent.y - visualH * 0.5;
                    dragActor.set_translation(
                        desiredLeft - dragActor.x,
                        desiredTop - dragActor.y,
                        0
                    );
                } else {
                    dragActor.set_translation(0, 0, 0);
                }

                // Shift docked cards dynamically while dragging inside the left strip
                if (dragEvent.x < stripRight && this._draggedCardGroupId !== null) {
                    const targetIdx = this._computeReorderIndex(dragEvent.y);
                    if (targetIdx !== this._cardReorderTargetIndex) {
                        this._cardReorderTargetIndex = targetIdx;
                        this._applyCardReorderShift(this._draggedCardGroupId, targetIdx);
                    }
                } else if (this._cardReorderTargetIndex !== null) {
                    this._cardReorderTargetIndex = null;
                    this._resetCardShifts(true);
                }

                return DND.DragMotionResult.CONTINUE;
            },
        };

        DND.addDragMonitor(this._dragMonitor);
    }

    private _removeDragMonitor(): void {
        if (this._dragMonitor) {
            DND.removeDragMonitor(this._dragMonitor);
            this._dragMonitor = null;
        }
    }

    /**
     * Computes insertion index (0..N) for a live window being dragged over the strip.
     */
    private _computeInsertIndex(pointerY: number): number {
        let index = 0;
        for (const groupId of this._orderedGroupIds) {
            const entry = this._cardMap.get(groupId);
            if (!entry || !entry.card.get_stage())
                continue;
            const [, y] = entry.card.get_transformed_position();
            const [, h] = entry.card.get_transformed_size();
            const unshiftedCenterY = y - entry.card.translation_y + h * 0.5;
            if (pointerY > unshiftedCenterY)
                index++;
        }
        return index;
    }

    /**
     * Computes target slot index (0..N-1) when reordering an existing card inside the strip.
     * Excludes the dragged card itself so dragging up and dragging down trigger symmetrically
     * at each neighboring card's vertical midpoint.
     */
    private _computeReorderIndex(pointerY: number): number {
        const count = this._orderedGroupIds.length;
        if (count <= 1)
            return 0;

        let index = 0;
        for (const groupId of this._orderedGroupIds) {
            if (groupId === this._draggedCardGroupId)
                continue;
            const entry = this._cardMap.get(groupId);
            if (!entry || !entry.card.get_stage())
                continue;
            const [, y] = entry.card.get_transformed_position();
            const [, h] = entry.card.get_transformed_size();
            const unshiftedCenterY = y - entry.card.translation_y + h * 0.5;
            if (pointerY > unshiftedCenterY)
                index++;
        }
        return clamp(index, 0, count - 1);
    }

    /**
     * Smoothly parts docked cards above & below `insertIndex` to open a gap
     * for a live window being dragged into the strip.
     */
    private _applyWindowInsertShift(insertIndex: number): void {
        const scale = this._getScaleFactor();
        const halfGap = Math.round(44 * scale);

        this._orderedGroupIds.forEach((groupId, idx) => {
            const entry = this._cardMap.get(groupId);
            if (!entry || !entry.card.get_stage())
                return;

            const shiftY = idx < insertIndex ? -halfGap : halfGap;
            easeSpring(entry.card, MOTION.SPRING, {
                translation_y: shiftY,
                duration: 280,
            });
        });
    }

    /**
     * Smoothly slides sibling cards up/down to preview reordering `draggedGroupId` to `targetIndex`.
     */
    private _applyCardReorderShift(draggedGroupId: number, targetIndex: number): void {
        const fromIndex = this._orderedGroupIds.indexOf(draggedGroupId);
        if (fromIndex === -1)
            return;

        const draggedEntry = this._cardMap.get(draggedGroupId);
        const scale = this._getScaleFactor();
        const cardH = draggedEntry?.card.height || Math.round((MAX_THUMB_HEIGHT + 22) * scale);
        const step = cardH + Math.round(STRIP_CARD_SPACING * scale);

        this._orderedGroupIds.forEach((groupId, idx) => {
            const entry = this._cardMap.get(groupId);
            if (!entry || !entry.card.get_stage() || groupId === draggedGroupId)
                return;

            let shiftY = 0;
            if (targetIndex > fromIndex && idx > fromIndex && idx <= targetIndex)
                shiftY = -step;
            else if (targetIndex < fromIndex && idx >= targetIndex && idx < fromIndex)
                shiftY = step;

            easeSpring(entry.card, MOTION.SPRING, {
                translation_y: shiftY,
                duration: 280,
            });
        });
    }

    private _resetCardShifts(animate: boolean): void {
        for (const entry of this._cardMap.values()) {
            if (!entry.card.get_stage())
                continue;
            if (animate) {
                easeSpring(entry.card, MOTION.SPRING, {
                    translation_y: 0,
                    duration: 280,
                });
            } else {
                entry.card.remove_transition('translation-y');
                entry.card.translation_y = 0;
            }
        }
    }

    /**
     * Clones a window actor and crops out invisible CSD drop-shadow margins
     * without adding an offscreen shader FBO (ideal for full-size drag previews).
     */
    private _createCroppedClone(
        metaWindow: Meta.Window,
        maxW: number,
        maxH: number
    ): Clutter.Actor | null {
        const windowActor = metaWindow.get_compositor_private() as Meta.WindowActor | null;
        if (!windowActor)
            return null;

        const frameRect = metaWindow.get_frame_rect();
        const bufferRect = metaWindow.get_buffer_rect();

        const [actorW, actorH] = windowActor.get_size();
        const bufW = bufferRect.width > 0 ? bufferRect.width : (actorW > 0 ? actorW : 800);
        const bufH = bufferRect.height > 0 ? bufferRect.height : (actorH > 0 ? actorH : 600);
        const frameW = frameRect.width > 0 ? frameRect.width : bufW;
        const frameH = frameRect.height > 0 ? frameRect.height : bufH;

        const ratio = Math.min(1.0, maxW / frameW, maxH / frameH);
        const viewW = Math.max(1, Math.round(frameW * ratio));
        const viewH = Math.max(1, Math.round(frameH * ratio));

        const offsetX = Math.max(0, frameRect.x - bufferRect.x);
        const offsetY = Math.max(0, frameRect.y - bufferRect.y);

        const viewport = new Clutter.Actor({
            width: viewW,
            height: viewH,
            clip_to_allocation: true,
            minification_filter: Clutter.ScalingFilter.LINEAR,
            magnification_filter: Clutter.ScalingFilter.LINEAR,
        });

        const clone = new Clutter.Clone({
            source: windowActor,
            x: -Math.round(offsetX * ratio),
            y: -Math.round(offsetY * ratio),
            width: Math.max(1, Math.round(bufW * ratio)),
            height: Math.max(1, Math.round(bufH * ratio)),
            minification_filter: Clutter.ScalingFilter.TRILINEAR,
            magnification_filter: Clutter.ScalingFilter.LINEAR,
        });

        Shell.util_set_hidden_from_pick(clone, true);
        Shell.util_set_hidden_from_pick(viewport, true);
        viewport.add_child(clone);
        return viewport;
    }

    /**
     * Clones a window actor, crops out invisible CSD drop-shadow margins,
     * and applies GPU anti-aliased rounded corners with an SDF-matched crisp rim border.
     */
    private _createRoundedThumbnail(
        metaWindow: Meta.Window,
        maxW: number,
        maxH: number,
        cornerRadius: number,
        borderWidth: number
    ): {actor: Clutter.Actor; effect: RoundedClipEffect} | null {
        const viewport = this._createCroppedClone(metaWindow, maxW, maxH);
        if (!viewport)
            return null;

        const effect = new RoundedClipEffect(cornerRadius, borderWidth, 0.24);
        viewport.add_effect(effect);
        return {actor: viewport, effect};
    }

    /**
     * Adds a two-layer Tailwind / Refactoring UI shadow (recessed soft key shadow + tight contact shadow)
     * sized to the thumbnail's exact visible SDF bounds (`aaPad = 2` px inset).
     * GNOME Shell St only supports one box-shadow per widget and forbids negative spread,
     * so the key shadow plate is inset slightly to emulate negative spread cleanly.
     */
    private _addDualShadow(
        parent: St.Widget,
        x: number,
        y: number,
        width: number,
        height: number,
        scale: number,
        opacity = 255
    ): void {
        const aaPad = 2;
        const baseX = x + aaPad;
        const baseY = y + aaPad;
        const baseW = Math.max(4, width - aaPad * 2);
        const baseH = Math.max(4, height - aaPad * 2);

        const insetX = Math.min(Math.round(3 * scale), Math.floor(Math.max(0, baseW - 4) / 2));
        const insetTop = Math.min(Math.round(2 * scale), Math.floor(Math.max(0, baseH - 4) / 2));
        const insetBottom = Math.min(Math.round(1 * scale), Math.max(0, baseH - 4 - insetTop));

        const keyShadow = new St.Widget({
            style_class: 'stage-manager-shadow-key',
            x: baseX + insetX,
            y: baseY + insetTop,
            width: Math.max(4, baseW - insetX * 2),
            height: Math.max(4, baseH - insetTop - insetBottom),
            opacity,
        });
        const tightShadow = new St.Widget({
            style_class: 'stage-manager-shadow-tight',
            x: baseX,
            y: baseY,
            width: baseW,
            height: baseH,
            opacity,
        });

        Shell.util_set_hidden_from_pick(keyShadow, true);
        Shell.util_set_hidden_from_pick(tightShadow, true);
        parent.add_child(keyShadow);
        parent.add_child(tightShadow);
    }

    private _onPointerHoverChanged(): void {
        if (!this._enabled || this._isCardDragging)
            return;

        const inZone = Boolean(this._strip?.hover || this._hotZone?.hover);
        if (inZone) {
            this._clearHideTimer();
            if (!this._pointerInZone) {
                this._pointerInZone = true;
                this._updateVisibility(true);
            }
        } else if (this._pointerInZone) {
            this._clearHideTimer();
            this._hideTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HIDE_DELAY_MS, () => {
                this._hideTimeoutId = 0;
                this._pointerInZone = Boolean(this._strip?.hover || this._hotZone?.hover);
                this._updateVisibility(true);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    private _layoutActors(): void {
        if (!this._enabled || !this._strip || !this._hotZone)
            return;

        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        const scale = this._getScaleFactor();
        const panelHeight = Main.panel.height || Math.round(32 * scale);
        const availHeight = monitor.height - panelHeight;

        this._hotZone.set_position(monitor.x, monitor.y + panelHeight);
        this._hotZone.set_size(Math.round(HOTZONE_WIDTH * scale), availHeight);

        const [, natHeight] = this._strip.get_preferred_height(-1);
        const stripY = Math.round(
            monitor.y + panelHeight + Math.max(12 * scale, (availHeight - natHeight) / 2)
        );
        this._strip.set_position(monitor.x, stripY);

        const stripColW = Math.round(STRIP_ZONE_WIDTH * scale);
        if (this._stripDropZone) {
            this._stripDropZone.set_position(monitor.x, monitor.y + panelHeight);
            this._stripDropZone.set_size(stripColW, availHeight);
        }

        if (this._stageDropTarget) {
            this._stageDropTarget.set_position(monitor.x + stripColW, monitor.y + panelHeight);
            this._stageDropTarget.set_size(
                Math.max(1, monitor.width - stripColW),
                availHeight
            );
        }
    }

    private _updateVisibility(animate: boolean): void {
        if (!this._enabled || !this._strip)
            return;

        const inFullscreen = Boolean(Main.layoutManager.primaryMonitor?.inFullscreen);
        const hiddenByShell = Main.overview.visible || inFullscreen;

        const shouldShow =
            !hiddenByShell &&
            this._groupCount > 0 &&
            (!this._isOverlapped || this._pointerInZone || this._isCardDragging || this._windowDragReveal);

        if (this._hotZone)
            this._hotZone.visible = !hiddenByShell && this._groupCount > 0;

        if (shouldShow === this._stripShown) {
            if (shouldShow)
                this._layoutActors();
            return;
        }

        this._stripShown = shouldShow;
        const scale = this._getScaleFactor();
        const hiddenOffset = -Math.round((MAX_THUMB_WIDTH + 48) * scale);

        if (shouldShow) {
            this._layoutActors();
            this._strip.visible = true;
            if (animate) {
                this._strip.translation_x = hiddenOffset;
                easeSpring(this._strip, MOTION.SPRING, {
                    translation_x: 0,
                    opacity: 255,
                    opacityDuration: 170,
                });

                // Subtle staggered fan-in so docked cards cascade expressively from top to bottom
                if (!isReducedMotion()) {
                    this._orderedGroupIds.forEach((groupId, idx) => {
                        const entry = this._cardMap.get(groupId);
                        if (!entry || !entry.card.get_stage())
                            return;
                        entry.card.remove_transition('translation-x');
                        entry.card.translation_x = -Math.round((14 + idx * 6) * scale);
                        easeSpring(entry.card, MOTION.SPRING, {
                            translation_x: 0,
                            delay: idx * CARD_STAGGER_MS,
                            duration: 320,
                        });
                    });
                }
            } else {
                this._strip.remove_all_transitions();
                this._strip.translation_x = 0;
                this._strip.opacity = 255;
                for (const entry of this._cardMap.values()) {
                    entry.card.remove_transition('translation-x');
                    entry.card.translation_x = 0;
                }
            }
        } else if (animate) {
            easeSpring(this._strip, MOTION.RETRACT, {
                translation_x: hiddenOffset,
                opacity: 0,
                opacityDuration: 150,
                onComplete: () => {
                    if (this._strip && !this._stripShown) {
                        this._strip.visible = false;
                        for (const entry of this._cardMap.values()) {
                            entry.card.remove_transition('translation-x');
                            entry.card.translation_x = 0;
                        }
                    }
                },
            });
        } else {
            this._strip.remove_all_transitions();
            this._strip.translation_x = hiddenOffset;
            this._strip.opacity = 0;
            this._strip.visible = false;
            for (const entry of this._cardMap.values()) {
                entry.card.remove_transition('translation-x');
                entry.card.translation_x = 0;
            }
        }
    }

    private _clearCards(): void {
        this._cardMap.clear();
        this._orderedGroupIds = [];
        this._groupCount = 0;
        if (this._strip)
            this._strip.destroy_all_children();
    }

    private _clearHideTimer(): void {
        if (this._hideTimeoutId) {
            GLib.Source.remove(this._hideTimeoutId);
            this._hideTimeoutId = 0;
        }
    }

    private _getScaleFactor(): number {
        return St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
    }
}
