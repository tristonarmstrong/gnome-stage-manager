import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SWITCH_GUARD_MS = 200;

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

export interface StageModelCallbacks {
    onChanged: () => void;
    onGeometryChanged: () => void;
    getSlotRect: (groupId: number) => SlotRect | null;
}

/**
 * Manages Stage Manager window groups, active stage state,
 * and automatic minimize/unminimize orchestration on the primary monitor.
 */
export class StageModel {
    private readonly _onChanged: () => void;
    private readonly _onGeometryChanged: () => void;
    private readonly _getSlotRect: (groupId: number) => SlotRect | null;

    private _enabled = false;
    private _isSwitching = false;
    private _switchGuardId = 0;
    private _refreshIdleId = 0;
    private _geometryIdleId = 0;
    private readonly _pendingWindowIdles = new Set<number>();

    private _nextGroupId = 1;
    private _activeGroupId: number | null = null;

    private readonly _groups = new Map<number, StageGroup>();
    private readonly _windowToGroup = new Map<Meta.Window, number>();
    private readonly _managedMinimized = new Set<Meta.Window>();
    private readonly _trackedWindows = new Set<Meta.Window>();

    private readonly _windowTracker: Shell.WindowTracker;

    constructor({onChanged, onGeometryChanged, getSlotRect}: StageModelCallbacks) {
        this._onChanged = onChanged;
        this._onGeometryChanged = onGeometryChanged;
        this._getSlotRect = getSlotRect;
        this._windowTracker = Shell.WindowTracker.get_default();
    }

    get activeGroupId(): number | null {
        return this._activeGroupId;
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
        this._clearTimers();
        this._disconnectGlobalSignals();

        for (const win of Array.from(this._trackedWindows))
            this._untrackWindow(win);

        if (restoreWindows)
            this._restoreManagedWindows();

        this._groups.clear();
        this._windowToGroup.clear();
        this._managedMinimized.clear();
        this._activeGroupId = null;
        this._isSwitching = false;
    }

    /**
     * Returns inactive groups on the current workspace sorted by most recently used.
     */
    getStripGroups(maxCount = 5): StageGroup[] {
        this._pruneInvalidWindows();

        const ws = global.workspace_manager.get_active_workspace();
        if (!ws)
            return [];

        const primary = Main.layoutManager.primaryIndex;
        const result: StageGroup[] = [];

        for (const group of this._groups.values()) {
            if (group.id === this._activeGroupId)
                continue;

            const wsWindows = group.windows.filter(w =>
                this._isWindowOnWorkspaceAndPrimary(w, ws, primary));
            if (wsWindows.length === 0)
                continue;

            result.push({
                id: group.id,
                windows: wsWindows,
                lastUsed: group.lastUsed,
            });
        }

        result.sort((a, b) => b.lastUsed - a.lastUsed);
        return result.slice(0, maxCount);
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
     * Switches the active stage to the specified group, minimizing other groups.
     */
    activateGroup(groupId: number, preferredFocusWindow: Meta.Window | null = null): void {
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

        // Minimize all other groups on this workspace & primary monitor
        for (const group of this._groups.values()) {
            if (group.id === groupId)
                continue;

            for (const win of group.windows) {
                if (!this._isWindowOnWorkspaceAndPrimary(win, ws, primary))
                    continue;
                if (!win.minimized && win.can_minimize()) {
                    this._applySlotGeometry(win, group.id);
                    this._managedMinimized.add(win);
                    win.minimize();
                }
            }
        }

        // Bring target group windows onto the stage
        this._activeGroupId = groupId;
        targetGroup.lastUsed = Date.now();

        const targetWsWindows = targetGroup.windows.filter(w =>
            this._isWindowOnWorkspaceAndPrimary(w, ws, primary));

        for (const win of targetWsWindows) {
            if (win.minimized) {
                this._applySlotGeometry(win, groupId);
                win.unminimize();
            }
            this._managedMinimized.delete(win);
            win.raise();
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
     */
    mergeGroupIntoActive(sourceGroupId: number): void {
        if (!this._enabled)
            return;

        if (this._activeGroupId === null || !this._groups.has(this._activeGroupId)) {
            this.activateGroup(sourceGroupId);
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

        for (const win of movedWindows) {
            if (!activeGroup.windows.includes(win))
                activeGroup.windows.push(win);
            this._windowToGroup.set(win, activeGroup.id);

            if (win.minimized) {
                this._applySlotGeometry(win, sourceGroupId);
                win.unminimize();
            }
            this._managedMinimized.delete(win);
            win.raise();
        }

        this._groups.delete(sourceGroupId);
        activeGroup.lastUsed = Date.now();

        const lastMoved = movedWindows[movedWindows.length - 1];
        if (lastMoved)
            lastMoved.activate(now);

        this._scheduleRefresh();
        this._scheduleGeometryUpdate();
    }

    private _connectGlobalSignals(): void {
        global.display.connectObject(
            'window-created', (_display: Meta.Display, win: Meta.Window) => this._onWindowCreated(win),
            'notify::focus-window', () => this._onFocusWindowChanged(),
            'window-entered-monitor', () => this._scheduleRefresh(),
            this
        );

        global.workspace_manager.connectObject(
            'active-workspace-changed', () => this._onWorkspaceChanged(),
            this
        );
    }

    private _disconnectGlobalSignals(): void {
        global.display.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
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
                    if (this._enabled && this._isEligibleWindow(win)) {
                        this._trackWindow(win);
                        this._assignInitialGroup(win);
                        this._scheduleRefresh();
                        this._scheduleGeometryUpdate();
                    }
                } catch {
                    // Window may have been destroyed before idle ran
                }
                return GLib.SOURCE_REMOVE;
            });
            this._pendingWindowIdles.add(idleId);
            return;
        }

        if (!this._isEligibleWindow(win))
            return;

        this._trackWindow(win);
        this._assignInitialGroup(win);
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
            'position-changed', () => this._scheduleGeometryUpdate(),
            'size-changed', () => this._scheduleGeometryUpdate(),
            'notify::maximized-horizontally', () => this._scheduleGeometryUpdate(),
            'notify::maximized-vertically', () => this._scheduleGeometryUpdate(),
            'workspace-changed', () => this._scheduleRefresh(),
            this
        );
    }

    private _untrackWindow(win: Meta.Window): void {
        if (!this._trackedWindows.has(win))
            return;

        try {
            win.disconnectObject(this);
        } catch {
            // Window may already be finalized
        }
        this._trackedWindows.delete(win);
    }

    private _onWindowUnmanaged(win: Meta.Window): void {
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
                    if (this._activeGroupId === groupId)
                        this._activeGroupId = null;
                }
            }
        }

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
                } else if (group && group.windows.every(w => w.minimized)) {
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
        if (win.skip_taskbar)
            return false;
        if (win.is_override_redirect())
            return false;
        if (win.get_transient_for())
            return false;
        if (!win.get_compositor_private())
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
        for (const [groupId, group] of this._groups.entries()) {
            group.windows = group.windows.filter(w => {
                const valid = w.get_compositor_private() !== null;
                if (!valid) {
                    this._windowToGroup.delete(w);
                    this._managedMinimized.delete(w);
                }
                return valid;
            });

            if (group.windows.length === 0) {
                this._groups.delete(groupId);
                if (this._activeGroupId === groupId)
                    this._activeGroupId = null;
            }
        }
    }

    private _applySlotGeometry(win: Meta.Window, groupId: number): void {
        try {
            const rect = this._getSlotRect(groupId);
            if (rect) {
                win.set_icon_geometry(new Mtk.Rectangle({
                    x: Math.round(rect.x),
                    y: Math.round(rect.y),
                    width: Math.max(1, Math.round(rect.width)),
                    height: Math.max(1, Math.round(rect.height)),
                }));
            }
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
}
