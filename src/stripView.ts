import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import type Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import type {SlotRect, StageGroup} from './stageModel.js';

const MAX_VISIBLE_GROUPS = 5;
const THUMB_WIDTH = 160;
const THUMB_HEIGHT = 102;
const STRIP_ZONE_WIDTH = 200;
const HOTZONE_WIDTH = 8;
const REST_TILT_DEG = 18;
const HOVER_TILT_DEG = 4;
const HIDE_DELAY_MS = 220;

export interface StripViewCallbacks {
    onActivateGroup: (groupId: number) => void;
    onMergeGroup: (groupId: number) => void;
}

/**
 * Renders the macOS Stage Manager-style left thumbnail strip with
 * live Clutter.Clone previews, 3D tilt, hover-to-reveal auto-hide,
 * and click / Shift+click / '+' button stage grouping.
 */
export class StripView {
    private readonly _onActivateGroup: (groupId: number) => void;
    private readonly _onMergeGroup: (groupId: number) => void;

    private _enabled = false;
    private _isOverlapped = false;
    private _pointerInZone = false;
    private _stripShown = false;
    private _hideTimeoutId = 0;

    private readonly _cardMap = new Map<number, St.Widget>();
    private _groupCount = 0;

    private readonly _windowTracker: Shell.WindowTracker;
    private _strip: St.BoxLayout | null = null;
    private _hotZone: St.Widget | null = null;

    constructor({onActivateGroup, onMergeGroup}: StripViewCallbacks) {
        this._onActivateGroup = onActivateGroup;
        this._onMergeGroup = onMergeGroup;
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

        Main.layoutManager.addChrome(this._hotZone, {trackFullscreen: true});
        Main.layoutManager.addChrome(this._strip, {trackFullscreen: true});

        this._strip.connectObject(
            'notify::hover', () => this._onPointerHoverChanged(),
            this
        );
        this._hotZone.connectObject(
            'notify::hover', () => this._onPointerHoverChanged(),
            this
        );

        Main.overview.connectObject(
            'showing', () => this._updateVisibility(false),
            'hidden', () => this._updateVisibility(true),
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

        Main.overview.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);

        this._clearCards();

        if (this._strip) {
            this._strip.disconnectObject(this);
            Main.layoutManager.removeChrome(this._strip);
            this._strip.destroy();
            this._strip = null;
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
    }

    /**
     * Rebuilds the strip cards from the current list of inactive stage groups.
     */
    setGroups(groups: StageGroup[]): void {
        if (!this._enabled || !this._strip)
            return;

        this._clearCards();

        const visibleGroups = groups.slice(0, MAX_VISIBLE_GROUPS);
        this._groupCount = visibleGroups.length;

        for (const group of visibleGroups) {
            const card = this._buildGroupCard(group);
            if (!card)
                continue;
            this._cardMap.set(group.id, card);
            this._strip.add_child(card);
        }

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
     * Returns an on-screen rectangle for a group's card so Mutter's
     * minimize/unminimize animation targets the left strip.
     */
    getSlotRect(groupId: number): SlotRect | null {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return null;

        const scale = this._getScaleFactor();
        const card = this._cardMap.get(groupId);
        if (card && card.get_stage()) {
            const [x, y] = card.get_transformed_position();
            const [width, height] = card.get_transformed_size();
            if (width > 10 && height > 10)
                return {x, y, width, height};
        }

        return {
            x: monitor.x + 14 * scale,
            y: monitor.y + monitor.height * 0.35,
            width: THUMB_WIDTH * scale,
            height: THUMB_HEIGHT * scale,
        };
    }

    private _buildGroupCard(group: StageGroup): St.Widget | null {
        const primaryWin = group.windows[group.windows.length - 1];
        if (!primaryWin)
            return null;

        const scale = this._getScaleFactor();
        const thumbW = Math.round(THUMB_WIDTH * scale);
        const thumbH = Math.round(THUMB_HEIGHT * scale);

        const app = this._windowTracker.get_window_app(primaryWin);
        const appName = app ? app.get_name() : (primaryWin.title || 'App');

        const cardRoot = new St.BoxLayout({
            style_class: 'stage-manager-card',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.CENTER,
        });

        const tiltContainer = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: thumbW,
            height: thumbH,
            pivot_point: new Graphene.Point({x: 0.0, y: 0.5}),
            rotation_angle_y: REST_TILT_DEG,
        });

        const thumbButton = new St.Button({
            style_class: 'stage-manager-thumb-frame',
            width: thumbW,
            height: thumbH,
            reactive: true,
            can_focus: false,
            clip_to_allocation: true,
        });

        const previewStage = new Clutter.Actor({
            width: thumbW,
            height: thumbH,
            clip_to_allocation: true,
        });

        if (group.windows.length > 1) {
            const backWin = group.windows[group.windows.length - 2];
            if (backWin) {
                const backClone = this._createScaledClone(backWin, thumbW * 0.82, thumbH * 0.82);
                if (backClone) {
                    backClone.set_position(
                        Math.round((thumbW - backClone.width) * 0.5 + 10 * scale),
                        Math.round((thumbH - backClone.height) * 0.5 - 6 * scale)
                    );
                    backClone.opacity = 185;
                    previewStage.add_child(backClone);
                }
            }
        }

        const frontClone = this._createScaledClone(primaryWin, thumbW - 8 * scale, thumbH - 8 * scale);
        if (frontClone) {
            const offsetX = group.windows.length > 1 ? -6 * scale : 0;
            const offsetY = group.windows.length > 1 ? 4 * scale : 0;
            frontClone.set_position(
                Math.round((thumbW - frontClone.width) * 0.5 + offsetX),
                Math.round((thumbH - frontClone.height) * 0.5 + offsetY)
            );
            previewStage.add_child(frontClone);
        }

        thumbButton.set_child(previewStage);
        thumbButton.connect('clicked', () => {
            const event = Clutter.get_current_event();
            const mods = event ? event.get_state() : 0;
            const shiftPressed = (mods & Clutter.ModifierType.SHIFT_MASK) !== 0;

            if (shiftPressed)
                this._onMergeGroup(group.id);
            else
                this._onActivateGroup(group.id);
        });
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

        if (group.windows.length > 1) {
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

        cardRoot.connect('notify::hover', () => {
            const hovered = cardRoot.hover;
            tiltContainer.ease({
                rotation_angle_y: hovered ? HOVER_TILT_DEG : REST_TILT_DEG,
                scale_x: hovered ? 1.05 : 1.0,
                scale_y: hovered ? 1.05 : 1.0,
                translation_x: hovered ? 6 * scale : 0,
                duration: hovered ? 150 : 180,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            mergeBtn.ease({
                opacity: hovered ? 255 : 0,
                duration: 120,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        });

        return cardRoot;
    }

    private _createScaledClone(metaWindow: Meta.Window, maxW: number, maxH: number): Clutter.Clone | null {
        const windowActor = metaWindow.get_compositor_private() as Meta.WindowActor | null;
        if (!windowActor)
            return null;

        let [w, h] = windowActor.get_size();
        if (w <= 0 || h <= 0) {
            const rect = metaWindow.get_frame_rect();
            w = rect.width || 800;
            h = rect.height || 600;
        }

        const ratio = Math.min(1.0, maxW / w, maxH / h);
        const clone = new Clutter.Clone({
            source: windowActor,
            width: Math.max(1, Math.round(w * ratio)),
            height: Math.max(1, Math.round(h * ratio)),
        });

        Shell.util_set_hidden_from_pick(clone, true);
        return clone;
    }

    private _onPointerHoverChanged(): void {
        if (!this._enabled)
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
    }

    private _updateVisibility(animate: boolean): void {
        if (!this._enabled || !this._strip)
            return;

        const shouldShow =
            !Main.overview.visible &&
            this._groupCount > 0 &&
            (!this._isOverlapped || this._pointerInZone);

        if (this._hotZone)
            this._hotZone.visible = !Main.overview.visible && this._groupCount > 0;

        if (shouldShow === this._stripShown) {
            if (shouldShow)
                this._layoutActors();
            return;
        }

        this._stripShown = shouldShow;
        const scale = this._getScaleFactor();
        const hiddenOffset = -Math.round((THUMB_WIDTH + 48) * scale);

        if (shouldShow) {
            this._layoutActors();
            this._strip.visible = true;
            if (animate) {
                this._strip.translation_x = hiddenOffset;
                this._strip.ease({
                    translation_x: 0,
                    opacity: 255,
                    duration: 200,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            } else {
                this._strip.translation_x = 0;
                this._strip.opacity = 255;
            }
        } else if (animate) {
            this._strip.ease({
                translation_x: hiddenOffset,
                opacity: 0,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_IN_CUBIC,
                onComplete: () => {
                    if (this._strip && !this._stripShown)
                        this._strip.visible = false;
                },
            });
        } else {
            this._strip.remove_all_transitions();
            this._strip.translation_x = hiddenOffset;
            this._strip.opacity = 0;
            this._strip.visible = false;
        }
    }

    private _clearCards(): void {
        this._cardMap.clear();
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
