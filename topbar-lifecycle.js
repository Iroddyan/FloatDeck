// Top bar methods grouped by concern; state remains on TopBar.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {LOG, PILL_CLASS} from './topbar-shared.js';

export class TopBarLifecycleMixin {
    _reset() {
        this._applied = false;
        this._panelStyled = false;
        this._hidden = [];
        this._dm = null;
        this._dmStyle = null;
        this._dmLabel = null;
        this._dmLabelWasVisible = false;
        this._dmCaptureId = 0;
        this._dmMenuId = 0;
        this._qs = null;
        this._qsCaptureId = 0;
        this._qsMenuId = 0;
        this._clockBox = null;
        this._timeLabel = null;
        this._dateLabel = null;
        this._notifPill = null;
        this._notifCountLabel = null;
        this._timerId = 0;
        this._sleepId = 0;
        this._pills = new Set();
        this._rightId = 0;
    }

    _safely(label, fn) {
        try {
            fn();
        } catch (e) {
            console.error(`${LOG} top bar ${label} failed`, e);
        }
    }

    _apply() {
        this._revert();
        if (!this._settings.get_boolean('topbar-enabled'))
            return;
        this._applied = true;

        if (this._settings.get_boolean('topbar-transparent'))
            this._safely('panel', () => this._stylePanel());
        if (this._settings.get_boolean('topbar-hide-activities'))
            this._safely('hide', () => this._hideItems());
        this._safely('date menu', () => this._tidyDateMenu());
        if (this._settings.get_boolean('topbar-clock'))
            this._safely('clock', () => this._buildClock());
        if (this._settings.get_boolean('topbar-notif-pill'))
            this._safely('notif pill', () => this._buildNotificationPill());
        if (this._settings.get_boolean('topbar-oneui-panels'))
            this._safely('quick settings hook', () => this._connectQuickSettingsHook());
        if (this._settings.get_boolean('topbar-pills'))
            this._safely('pills', () => this._stylePills());
    }

    _revert() {
        for (const kind of ['calendar', 'notifications', 'quick-settings'])
            this._panels?.unregisterTrigger(kind);
        this._removeTimer();

        if (this._sleepId) {
            Gio.DBus.system.signal_unsubscribe(this._sleepId);
            this._sleepId = 0;
        }

        for (const [source, ids] of this._sourceSignals) {
            for (const id of ids) {
                try {
                    source.disconnect(id);
                } catch (e) {
                    // Already finalized.
                }
            }
        }
        this._sourceSignals.clear();

        for (const [obj, id] of this._trayIds) {
            try {
                obj.disconnect(id);
            } catch (e) {
                // Already disconnected.
            }
        }
        this._trayIds = [];

        this._disconnectQuickSettingsHook();

        if (this._dm) {
            if (this._dmCaptureId) {
                try { this._dm.disconnect(this._dmCaptureId); } catch (e) {}
                this._dmCaptureId = 0;
            }
            if (this._dmMenuId && this._dm.menu) {
                try { this._dm.menu.disconnect(this._dmMenuId); } catch (e) {}
                this._dmMenuId = 0;
            }
            this._dm.set_style(this._dmStyle ?? null);
            if (this._dmLabel && this._dmLabelWasVisible)
                this._dmLabel.show();
        }
        this._dm = this._dmStyle = this._dmLabel = null;

        if (this._rightId) {
            try {
                Main.panel._rightBox.disconnect(this._rightId);
            } catch (e) {
                // Box already destroyed.
            }
            this._rightId = 0;
        }

        for (const button of this._pills)
            button.remove_style_class_name(PILL_CLASS);
        this._pills.clear();

        if (this._notifPill) {
            this._notifPill.destroy();
            this._notifPill = this._notifCountLabel = null;
        }

        if (this._clockBox) {
            this._clockBox.destroy();
            this._clockBox = this._timeLabel = this._dateLabel = null;
        }

        for (const actor of this._hidden)
            actor.show();
        this._hidden = [];

        if (this._panelStyled)
            Main.panel.remove_style_class_name('oneui-bar');
        this._panelStyled = false;

        this._applied = false;
    }

    _stylePanel() {
        Main.panel.add_style_class_name('oneui-bar');
        this._panelStyled = true;
    }

    _hideItems() {
        for (const key of ['activities', 'appMenu']) {
            const item = Main.panel.statusArea[key];
            const actor = item?.container ?? item;
            if (actor?.visible) {
                actor.hide();
                this._hidden.push(actor);
            }
        }
    }

    _tidyDateMenu() {
        const dm = Main.panel.statusArea.dateMenu;
        if (!dm)
            return;

        this._dm = dm;
        this._dmStyle = dm.get_style();

        const label = dm._clockDisplay;
        if (label) {
            this._dmLabel = label;
            this._dmLabelWasVisible = label.visible;
            label.hide();
        }

        const width = this._settings.get_int('capsule-width');
        dm.set_style(`min-width: ${width}px; background-color: transparent;`);

        this._dmCaptureId = dm.connect('captured-event', (_actor, event) => {
            const type = event.type();
            if ((type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.TOUCH_BEGIN) &&
                this._settings?.get_boolean('topbar-oneui-panels')) {
                this._panels?.toggle('notifications', this._notifPill);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        if (dm.menu) {
            this._dmMenuId = dm.menu.connect('open-state-changed', (menu, isOpen) => {
                if (isOpen && this._settings?.get_boolean('topbar-oneui-panels')) {
                    menu.close(false);
                    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                        this._panels?.toggle('notifications', this._notifPill);
                        return GLib.SOURCE_REMOVE;
                    });
                }
            });
        }
    }
}
