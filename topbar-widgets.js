// Top bar methods grouped by concern; state remains on TopBar.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {LOG, PILL_CLASS} from './topbar-shared.js';

export class TopBarWidgetsMixin {
    _toggleClockTarget(actor) {
        if (this._settings?.get_boolean('topbar-oneui-panels'))
            this._panels?.toggle('calendar', actor);
        else
            Main.panel.statusArea.dateMenu?.menu?.toggle();
    }

    _toggleNotifTarget(actor) {
        if (this._settings?.get_boolean('topbar-oneui-panels'))
            this._panels?.toggle('notifications', actor);
        else
            Main.panel.statusArea.dateMenu?.menu?.toggle();
    }

    _buildClock() {
        const box = new St.BoxLayout({
            style_class: 'oneui-bar-clock',
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._timeLabel = new St.Label({
            style_class: 'oneui-bar-time',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._dateLabel = new St.Label({
            style_class: 'oneui-bar-date',
            y_align: Clutter.ActorAlign.CENTER,
            visible: this._settings.get_boolean('topbar-date'),
        });
        box.add_child(this._timeLabel);
        box.add_child(this._dateLabel);

        box.connect('button-press-event', (_a, event) => {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            this._toggleClockTarget(box);
            return Clutter.EVENT_STOP;
        });
        box.connect('touch-event', (_a, event) => {
            if (event.type() !== Clutter.EventType.TOUCH_BEGIN)
                return Clutter.EVENT_PROPAGATE;
            this._toggleClockTarget(box);
            return Clutter.EVENT_STOP;
        });

        Main.panel._leftBox.insert_child_at_index(box, 0);
        this._clockBox = box;
        if (this._settings.get_boolean('topbar-oneui-panels'))
            this._panels?.registerTrigger('calendar', box);

        this._tick();
        this._armTimer();

        this._sleepId = Gio.DBus.system.signal_subscribe(
            'org.freedesktop.login1', 'org.freedesktop.login1.Manager',
            'PrepareForSleep', '/org/freedesktop/login1', null,
            Gio.DBusSignalFlags.NONE,
            (_c, _s, _o, _i, _n, params) => {
                const [sleeping] = params.deepUnpack();
                if (!sleeping) {
                    this._tick();
                    this._armTimer();
                }
            });
    }

    _buildNotificationPill() {
        const pill = new St.BoxLayout({
            style_class: 'oneui-bar-pill oneui-notif-pill',
            reactive: true,
            track_hover: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const icon = new St.Icon({
            icon_name: 'notifications-symbolic',
            icon_size: 14,
            style_class: 'oneui-bar-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._notifCountLabel = new St.Label({
            style_class: 'oneui-notif-pill-count',
            y_align: Clutter.ActorAlign.CENTER,
            text: '',
        });

        pill.add_child(icon);
        pill.add_child(this._notifCountLabel);
        pill.connect('button-press-event', (_a, event) => {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            this._toggleNotifTarget(pill);
            return Clutter.EVENT_STOP;
        });
        pill.connect('touch-event', (_a, event) => {
            if (event.type() !== Clutter.EventType.TOUCH_BEGIN)
                return Clutter.EVENT_PROPAGATE;
            this._toggleNotifTarget(pill);
            return Clutter.EVENT_STOP;
        });

        Main.panel._rightBox.insert_child_at_index(pill, 0);
        this._notifPill = pill;
        if (this._settings.get_boolean('topbar-oneui-panels'))
            this._panels?.registerTrigger('notifications', pill);

        const syncCount = () => {
            if (!this._notifCountLabel)
                return;
            let count = 0;
            for (const src of Main.messageTray.getSources?.() ?? [])
                count += src.notifications?.length ?? 0;
            this._notifCountLabel.text = count > 0 ? String(count) : '';
            this._notifCountLabel.visible = count > 0;
        };

        const unwatchSource = source => {
            const ids = this._sourceSignals.get(source);
            if (!ids)
                return;
            this._sourceSignals.delete(source);
            for (const id of ids) {
                try {
                    source.disconnect(id);
                } catch (e) {
                    // Already finalized.
                }
            }
        };

        const watchSource = source => {
            if (this._sourceSignals.has(source))
                return;
            const ids = [];
            for (const signal of ['notification-added', 'notification-removed', 'notify::count']) {
                try {
                    ids.push(source.connect(signal, syncCount));
                } catch (e) {
                    // Older or alternate notification sources may omit these signals.
                }
            }
            try {
                ids.push(source.connect('destroy', () => {
                    unwatchSource(source);
                    syncCount();
                }));
            } catch (e) {
                // Optional.
            }
            this._sourceSignals.set(source, ids);
        };

        for (const source of Main.messageTray.getSources?.() ?? [])
            watchSource(source);
        this._trayIds.push([
            Main.messageTray,
            Main.messageTray.connect('source-added', (_tray, source) => {
                watchSource(source);
                syncCount();
            }),
        ]);
        this._trayIds.push([
            Main.messageTray,
            Main.messageTray.connect('source-removed', (_tray, source) => {
                unwatchSource(source);
                syncCount();
            }),
        ]);
        syncCount();
    }

    _tick() {
        if (!this._timeLabel)
            return;
        const now = GLib.DateTime.new_now_local();
        const twelve = this._interface?.get_string('clock-format') === '12h';
        this._timeLabel.text = now.format(twelve ? '%-I:%M' : '%H:%M');
        this._dateLabel.text = now.format('%a, %b %-d');
    }

    _armTimer() {
        this._removeTimer();
        const seconds = 60 - GLib.DateTime.new_now_local().get_second();
        this._timerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, Math.max(1, seconds), () => {
                this._timerId = 0;
                this._tick();
                this._armTimer();
                return GLib.SOURCE_REMOVE;
            });
    }

    _removeTimer() {
        if (this._timerId) {
            GLib.Source.remove(this._timerId);
            this._timerId = 0;
        }
    }
}
