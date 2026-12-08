// Notification Island: On-screen display (volume / brightness etc.): OSD view, fill bar, OSD monitor hookup.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {EASE_OUT_QUAD} from './island-constants.js';
import {ActivityLane} from './island-activity.js';

/**
 * Mixin: methods are copied onto NotificationIslandExtension.prototype
 * (see applyMixins in extension.js). State lives on the extension instance.
 */
export class OsdMixin {
    _buildOsdView() {
        const view = new St.BoxLayout({style_class: 'dynisle-view dynisle-osd-view', visible: false});
        this._osdIcon = new St.Icon({
            style_class: 'dynisle-icon',
            icon_size: 24,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._osdTrack = new St.Widget({
            style_class: 'dynisle-osd-track',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._osdFill = new St.Widget({style_class: 'dynisle-osd-fill', width: 0});
        this._osdTrack.add_child(this._osdFill);
        this._osdTrack.connect('notify::width', () => this._syncOsdFill());
        this._osdValue = new St.Label({
            style_class: 'dynisle-osd-value',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });

        view.add_child(this._osdIcon);
        view.add_child(this._osdTrack);
        view.add_child(this._osdValue);
        return view;
    }

    _syncOsdFill(animate = false) {
        if (!this._osdTrack || !this._osdFill)
            return;

        const width = Math.round(this._osdTrack.width * this._osdFraction);
        this._osdFill.remove_all_transitions();
        if (animate)
            this._osdFill.ease({width, duration: 100, mode: EASE_OUT_QUAD});
        else
            this._osdFill.width = width;
    }

    _startOsd() {
        const osd = Main.osdWindowManager;
        if (!osd)
            return;

        this._osdWrapped = [];
        for (const [name, monitorFirst] of [['show', true], ['showOne', true], ['showAll', false]]) {
            const original = osd[name];
            if (typeof original !== 'function')
                continue;

            const hadOwn = Object.prototype.hasOwnProperty.call(osd, name);
            const wrapper = (...args) => {
                if (this._osdPassthrough || !this._pill || Main.sessionMode.isLocked)
                    return original.apply(osd, args);

                try {
                    const rest = (monitorFirst && !(args[0] instanceof Gio.Icon))
                        ? args.slice(1) : args;

                    // GNOME raises a headphone-icon OSD when a Bluetooth sink's
                    // port/profile becomes active. Suppress that status popup so
                    // reconnects don't masquerade as user volume changes.
                    if (this._isBluetoothHeadphoneOsd(rest))
                        return undefined;

                    this._onOsd(...rest);
                } catch (e) {
                    this._osdPassthrough = true;
                    try {
                        return original.apply(osd, args);
                    } finally {
                        this._osdPassthrough = false;
                    }
                }
                return undefined;
            };
            osd[name] = wrapper;
            this._osdWrapped.push({name, wrapper, original, hadOwn});
        }
        this._osdPatched = this._osdWrapped.length > 0;
    }

    _isBluetoothHeadphoneOsd(args) {
        if (!this._lastBluetoothConnectAt || args[1] != null)
            return false;

        const elapsedMs = GLib.get_monotonic_time() / 1000 - this._lastBluetoothConnectAt;
        if (elapsedMs < 0 || elapsedMs > 8000)
            return false;

        const icon = args[0];
        if (!(icon instanceof Gio.ThemedIcon))
            return false;

        return icon.get_names().includes('audio-headphones-symbolic');
    }

    _stopOsd() {
        if (!this._osdPatched)
            return;
        this._osdPatched = false;
        const osd = Main.osdWindowManager;
        for (const {name, wrapper, original, hadOwn} of this._osdWrapped ?? []) {
            if (!osd || osd[name] !== wrapper)
                continue;
            if (hadOwn)
                osd[name] = original;
            else
                delete osd[name];
        }
        this._osdWrapped = [];
    }

    _onOsd(icon, label, level, maxLevel) {
        let fraction = null;
        let percent = 0;
        if (typeof level === 'number' && Number.isFinite(level)) {
            const denom = maxLevel || 1;
            const isPercentScale = maxLevel >= 10 || (!maxLevel && level > 1);
            if (isPercentScale) {
                const ratio = level / (maxLevel || 100);
                percent = Math.round(ratio * 100);
                fraction = Math.min(Math.max(ratio, 0), 1);
            } else {
                percent = Math.round(level * 100);
                fraction = Math.min(Math.max(level / denom, 0), 1);
            }
        }

        const value = fraction !== null ? `${percent}%` : String(label ?? '');
        this._enqueue({
            key: 'osd:level',
            source: 'osd',
            type: 'osd',
            kind: 'osd',
            lane: ActivityLane.FEEDBACK,
            priority: 2,
            immediate: true,
            staleTtlMs: 1500,
            timeout: this._ms('osd-seconds'),
            data: {icon, label: value, fraction},
        });
    }

    _fillOsd({icon, label, fraction}) {
        if (icon instanceof Gio.Icon) {
            this._osdIcon.gicon = icon;
            this._osdIcon.visible = true;
        } else if (typeof icon === 'string' && icon) {
            this._osdIcon.icon_name = icon;
            this._osdIcon.visible = true;
        } else {
            this._osdIcon.visible = false;
        }

        this._osdFraction = fraction ?? 0;
        this._osdTrack.visible = fraction !== null;
        this._syncOsdFill(true);
        this._osdValue.text = label;
    }
}
