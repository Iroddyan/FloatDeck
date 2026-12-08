// Top bar methods grouped by concern; state remains on TopBar.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {LOG, PILL_CLASS} from './topbar-shared.js';

export class TopBarIntegrationMixin {
    _stylePills() {
        const area = Main.panel.statusArea;
        const buttons = [];
        if (area.quickSettings)
            buttons.push(area.quickSettings);

        for (const [key, item] of Object.entries(area)) {
            if (key.toLowerCase().includes('vitals'))
                buttons.push(item);
        }

        for (const button of buttons) {
            if (this._pills.has(button))
                continue;
            button.add_style_class_name(PILL_CLASS);
            this._pills.add(button);
        }

        if (!this._rightId) {
            try {
                this._rightId = Main.panel._rightBox.connect(
                    'child-added', () => this._stylePills());
            } catch (e) {
                console.warn(`${LOG} top bar: cannot watch right box`, e);
            }
        }
    }

    _connectQuickSettingsHook() {
        const qs = Main.panel.statusArea.quickSettings;
        if (!qs || this._qs === qs)
            return;
        this._disconnectQuickSettingsHook();
        this._qs = qs;
        this._panels?.registerTrigger('quick-settings', qs);
        this._qsCaptureId = qs.connect('captured-event', (_actor, event) => {
            const type = event.type();
            if (type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.TOUCH_BEGIN) {
                this._panels?.toggle('quick-settings', qs);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        if (qs.menu) {
            this._qsMenuId = qs.menu.connect('open-state-changed', (menu, isOpen) => {
                if (!isOpen)
                    return;
                menu.close(false);
                GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this._panels?.toggle('quick-settings', qs);
                    return GLib.SOURCE_REMOVE;
                });
            });
        }
    }

    _disconnectQuickSettingsHook() {
        if (!this._qs)
            return;
        if (this._qsCaptureId) {
            try { this._qs.disconnect(this._qsCaptureId); } catch (e) {}
            this._qsCaptureId = 0;
        }
        if (this._qsMenuId && this._qs.menu) {
            try { this._qs.menu.disconnect(this._qsMenuId); } catch (e) {}
            this._qsMenuId = 0;
        }
        this._qs = null;
    }
}
