// Notification Island: Idle capsule: clock, unread dot, rest-state logic (idle / compact / hidden), fullscreen suppression.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {EASE_OUT_QUAD, EASE_IN_OUT_CUBIC, HIDE_MS, IDLE_DOT_MARGIN, LOG} from './island-constants.js';

/**
 * Mixin: methods are copied onto NotificationIslandExtension.prototype
 * (see applyMixins in extension.js). State lives on the extension instance.
 */
export class IdleMixin {
    _buildIdleView() {
        const view = new St.Widget({
            style_class: 'dynisle-idle',
            layout_manager: new Clutter.BinLayout(),
            visible: false,
            opacity: 0,
        });

        this._idleTime = new St.Label({
            style_class: 'dynisle-idle-time',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
        });
        this._idleModes = new St.BoxLayout({
            style_class: 'dynisle-idle-modes',
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
            visible: false,
        });
        this._idleAwakeIcon = new St.Icon({
            icon_name: 'changes-prevent-symbolic', icon_size: 12,
            style_class: 'dynisle-idle-mode', visible: false,
        });
        this._idleDndIcon = new St.Icon({
            icon_name: 'notifications-disabled-symbolic', icon_size: 12,
            style_class: 'dynisle-idle-mode', visible: false,
        });
        this._idleModes.add_child(this._idleAwakeIcon);
        this._idleModes.add_child(this._idleDndIcon);

        this._idleDot = new St.Widget({
            style_class: 'dynisle-idle-dot',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
            visible: false,
        });

        view.add_child(this._idleTime);
        view.add_child(this._idleModes);
        view.add_child(this._idleDot);
        return view;
    }

    _layoutIdleView() {
        if (!this._idleView)
            return;
        const [capW, capH] = this._capsule();
        this._idleView.set_size(capW, capH);
        this._idleView.y = 0;
        this._idleDot.margin_right = Math.round(IDLE_DOT_MARGIN * this._scale());
        this._idleModes.margin_left = Math.round(IDLE_DOT_MARGIN * this._scale());
        this._idleTime.visible = this._cfgBool('idle-show-time');
    }

    _wantIdleContent() {
        return !!this._pill && this._kind === null && this._idleWanted() &&
            (this._cfgBool('idle-show-time') || this._cfgBool('idle-show-unread') ||
                this._modesWanted());
    }

    // Keep awake / Do not disturb glyphs at the left edge of the capsule.
    _modesWanted() {
        if (!this._settings || !this._cfgBool('idle-show-modes'))
            return false;
        const modes = this._panelManager?.activeModes?.();
        return Boolean(modes && (modes.awake || modes.dnd));
    }

    _updateIdleModes() {
        if (!this._idleModes || !this._settings)
            return;
        const show = this._cfgBool('idle-show-modes');
        const modes = (show && this._panelManager?.activeModes?.()) || {awake: false, dnd: false};
        this._idleAwakeIcon.visible = Boolean(modes.awake);
        this._idleDndIcon.visible = Boolean(modes.dnd);
        this._idleModes.visible = this._idleAwakeIcon.visible || this._idleDndIcon.visible;
        this._syncIdleContent();
    }

    _showIdleView(delay = 0, morph = false) {
        const view = this._idleView;
        const pill = this._pill;
        if (!view || !pill)
            return;
        if (!this._wantIdleContent()) {
            this._hideIdleView(true);
            return;
        }

        const [capW] = this._capsule();
        this._layoutIdleView();
        this._updateIdleTime();
        this._updateIdleDot(true);
        this._startClock();

        view.remove_all_transitions();
        if (!view.visible)
            view.set({visible: true, opacity: 0});
        view.x = morph ? Math.round((pill.width - capW) / 2) : 0;
        view.ease({opacity: 255, duration: 180, delay, mode: EASE_OUT_QUAD});
        if (morph)
            view.ease({x: 0, duration: HIDE_MS, mode: EASE_IN_OUT_CUBIC});
    }

    _hideIdleView(instant = false) {
        const view = this._idleView;
        if (!view)
            return;
        this._removeSource('_clockId');
        if (!view.visible)
            return;

        view.remove_all_transitions();
        if (instant) {
            view.opacity = 0;
            view.hide();
            return;
        }
        view.ease({
            opacity: 0,
            duration: 90,
            mode: EASE_OUT_QUAD,
            onComplete: () => {
                if (this._kind !== null)
                    this._idleView?.hide();
            },
        });
    }

    _syncIdleContent() {
        if (!this._pill)
            return;
        this._updateIdleTime();
        this._updateIdleDot(true);
        if (this._kind === null && this._pill.visible)
            this._showIdleView();
    }

    _updateIdleTime() {
        if (!this._idleTime)
            return;
        const twelveHour = this._interfaceSettings?.get_string('clock-format') === '12h';
        this._idleTime.text =
            GLib.DateTime.new_now_local().format(twelveHour ? '%-I:%M %p' : '%H:%M') ?? '';
    }

    _startClock() {
        if (!this._cfgBool('idle-show-time')) {
            this._removeSource('_clockId');
            return;
        }
        if (!this._clockId)
            this._scheduleClock();
    }

    _scheduleClock() {
        const now = GLib.DateTime.new_now_local();
        const ms = (60 - now.get_second()) * 1000 - Math.floor(now.get_microsecond() / 1000) + 40;
        this._clockId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(ms, 100), () => {
            this._clockId = 0;
            this._updateIdleTime();
            if (this._wantIdleContent() && this._idleView?.visible)
                this._scheduleClock();
            return GLib.SOURCE_REMOVE;
        });
    }

    _unreadWanted() { return this._cfgBool('idle-show-unread') && this._hasUnread(); }

    _hasUnread() {
        try {
            const indicator = this._unreadIndicator;
            if (indicator)
                return !!indicator.visible;

            let unseen = 0;
            for (const source of Main.messageTray.getSources?.() ?? [])
                unseen += source.unseenCount ?? 0;
            return unseen > 0;
        } catch (e) {
            return false;
        }
    }

    _updateIdleDot(instant = false) {
        const dot = this._idleDot;
        if (!dot || !this._settings)
            return;

        const on = this._unreadWanted();
        dot.remove_all_transitions();
        if (instant) {
            dot.set({visible: on, opacity: on ? 255 : 0});
            return;
        }
        if (on) {
            if (!dot.visible)
                dot.set({visible: true, opacity: 0});
            dot.ease({opacity: 255, duration: 200, mode: EASE_OUT_QUAD});
        } else if (dot.visible) {
            dot.ease({
                opacity: 0,
                duration: 160,
                mode: EASE_OUT_QUAD,
                onComplete: () => {
                    if (!this._unreadWanted())
                        this._idleDot?.hide();
                },
            });
        }
    }

    _startUnread() {
        this._bindUnreadIndicator();
        this._unreadModeId = Main.sessionMode.connect('updated', () => {
            this._bindUnreadIndicator();
            this._updateIdleDot();
        });
        this._updateIdleDot(true);
    }

    _stopUnread() {
        this._unbindUnread();
        if (this._unreadModeId) {
            Main.sessionMode.disconnect(this._unreadModeId);
            this._unreadModeId = 0;
        }
    }

    _bindUnreadIndicator() {
        this._unbindUnread();
        const dateMenu = Main.panel?.statusArea?.dateMenu;
        const indicator = dateMenu?._indicator;
        if (indicator) {
            this._unreadIndicator = indicator;
            this._unreadIds.push([indicator, indicator.connect('notify::visible', () => {
                this._updateIdleDot();
            })]);
            this._unreadIds.push([indicator, indicator.connect('destroy', () => {
                this._unreadIndicator = null;
            })]);
            return;
        }

        const menu = dateMenu?.menu;
        if (menu) {
            this._unreadIds.push([menu, menu.connect('open-state-changed', () => {
                this._updateIdleDot();
            })]);
        }
    }

    _unbindUnread() {
        for (const [object, id] of this._unreadIds ?? []) {
            try {
                object.disconnect(id);
            } catch (e) {
                // Gone.
            }
        }
        this._unreadIds = [];
        this._unreadIndicator = null;
    }

    _startIdle() {
        this._idleSignals = [];
        const connect = (object, signal, force = false) => {
            try {
                const id = object.connect(signal, () => {
                    if (force && this._popup)
                        this._repositionOpenPopup();
                    this._updateRest(force);
                });
                this._idleSignals.push([object, id]);
            } catch (e) {
                console.warn(`${LOG} could not watch '${signal}'`, e);
            }
        };
        connect(Main.layoutManager, 'in-fullscreen-changed');
        connect(Main.layoutManager, 'monitors-changed', true);
        connect(Main.sessionMode, 'updated');

        try {
            this._sleepSubId = Gio.DBus.system.signal_subscribe(
                'org.freedesktop.login1', 'org.freedesktop.login1.Manager', 'PrepareForSleep',
                '/org/freedesktop/login1', null, Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, _signal, params) => {
                    const [sleeping] = params.deepUnpack();
                    if (sleeping || !this._pill)
                        return;
                    this._removeSource('_clockId');
                    this._updateIdleTime();
                    if (this._wantIdleContent() && this._idleView?.visible)
                        this._startClock();
                });
        } catch (e) {
            console.warn(`${LOG} could not watch for suspend/resume`, e);
        }
    }

    _stopIdle() {
        for (const [object, id] of this._idleSignals ?? []) {
            try {
                object.disconnect(id);
            } catch (e) {
                // Gone.
            }
        }
        this._idleSignals = null;
        if (this._sleepSubId) {
            Gio.DBus.system.signal_unsubscribe(this._sleepSubId);
            this._sleepSubId = 0;
        }
    }

    _idleWanted() {
        if (!this._settings || !this._cfgBool('idle-enabled'))
            return false;
        if (Main.sessionMode.isLocked)
            return false;
        return !this._fullscreenSuppressed();
    }

    _fullscreenSuppressed() {
        return !this._cfgBool('show-in-fullscreen') &&
            !!Main.layoutManager.primaryMonitor?.inFullscreen;
    }

    _restKind() {
        if (!this._settings || !this._mediaEntry)
            return null;
        if (Main.sessionMode.isLocked)
            return null;
        if (this._fullscreenSuppressed())
            return null;
        return 'compact';
    }

    _updateRest(force = false) {
        const pill = this._pill;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!pill || !monitor)
            return;

        if (this._popup) {
            if (this._kind === 'media' && !this._mediaEntry)
                this._advance();
            return;
        }

        if (this._restKind() === 'compact') {
            if (force || this._kind !== 'compact')
                this._presentCompact();
            this._syncWave();
            return;
        }

        if (this._kind === 'compact') {
            this._collapseToIdle();
            return;
        }

        if (!this._idleWanted()) {
            if (pill.visible) {
                pill.remove_all_transitions();
                this._hideAll();
            }
            return;
        }

        const [capW, capH] = this._capsule();
        const fadeIn = !pill.visible;

        pill.remove_all_transitions();
        for (const v of Object.values(this._views)) {
            v.remove_all_transitions();
            v.hide();
        }
        pill.set({
            visible: true,
            x: Math.round(monitor.x + (monitor.width - capW) / 2),
            y: monitor.y + Math.round(this._cfgInt('top-margin') * this._scale()),
            width: capW,
            height: capH,
            opacity: fadeIn ? 0 : 255,
        });
        if (fadeIn)
            pill.ease({opacity: 255, duration: 220, mode: EASE_OUT_QUAD});
        this._showIdleView();
    }
}
