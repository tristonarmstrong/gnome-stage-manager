// SPDX-License-Identifier: GPL-3.0-or-later

import GObject from 'gi://GObject';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {StageModel} from './stageModel.js';
import {StripView} from './stripView.js';

class StageManagerToggle extends QuickSettings.QuickToggle {
    static {
        GObject.registerClass(this);
    }

    constructor(onToggled: (checked: boolean) => void) {
        super({
            title: 'Stage Manager',
            iconName: 'view-grid-symbolic',
            toggleMode: true,
        });

        this.checked = true;
        this.connect('notify::checked', () => {
            onToggled(this.checked);
        });
    }
}

class StageManagerIndicator extends QuickSettings.SystemIndicator {
    static {
        GObject.registerClass(this);
    }

    private readonly _toggle: StageManagerToggle;

    constructor(onToggled: (checked: boolean) => void) {
        super();

        this._toggle = new StageManagerToggle(onToggled);
        this.quickSettingsItems.push(this._toggle);
    }

    override destroy(): void {
        this.quickSettingsItems.forEach(item => item.destroy());
        this.quickSettingsItems = [];
        super.destroy();
    }
}

export default class StageManagerExtension extends Extension {
    private _active = false;
    private _model: StageModel | null = null;
    private _stripView: StripView | null = null;
    private _indicator: StageManagerIndicator | null = null;

    override enable(): void {
        this._active = false;

        this._stripView = new StripView({
            onActivateGroup: groupId => this._model?.activateGroup(groupId),
            onMergeGroup: (groupId, dropPoint) => this._model?.mergeGroupIntoActive(groupId, dropPoint),
            onReorderGroup: (groupId, targetIndex) => this._model?.reorderStripGroup(groupId, targetIndex),
        });

        this._model = new StageModel({
            onChanged: () => this._syncStrip(),
            onGeometryChanged: () => this._syncOverlap(),
            getSlotRect: groupId => this._stripView?.getSlotRect(groupId) ?? null,
            onWindowDragUpdate: state => this._stripView?.updateWindowDrag(state),
            getWindowDragInsertIndex: () => this._stripView?.getWindowDragInsertIndex(),
        });

        this._indicator = new StageManagerIndicator(checked => {
            this._setStageManagerActive(checked);
        });
        Main.panel.statusArea.quickSettings?.addExternalIndicator(this._indicator);

        this._setStageManagerActive(true);
    }

    override disable(): void {
        this._setStageManagerActive(false, {restoreWindows: true});

        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }

        this._model = null;
        this._stripView = null;
    }

    private _setStageManagerActive(
        active: boolean,
        {restoreWindows = true}: {restoreWindows?: boolean} = {}
    ): void {
        if (this._active === active)
            return;

        this._active = active;

        if (active) {
            this._stripView?.enable();
            this._model?.enable();
            this._syncStrip();
            this._syncOverlap();
        } else {
            this._model?.disable({restoreWindows});
            this._stripView?.disable();
        }
    }

    private _syncStrip(): void {
        if (!this._active || !this._model || !this._stripView)
            return;

        const groups = this._model.getStripGroups();
        this._stripView.setGroups(groups);
        this._syncOverlap();
    }

    private _syncOverlap(): void {
        if (!this._active || !this._model || !this._stripView)
            return;

        const activeWindows = this._model.getActiveStageWindows();
        this._stripView.updateOverlap(activeWindows);
    }
}
