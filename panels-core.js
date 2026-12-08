// One UI panel manager methods grouped by concern; state stays on OneUIPanelManager.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import NM from 'gi://NM';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';
import {DBusEventSource} from 'resource:///org/gnome/shell/ui/calendar.js';
import {EASE_OUT_EXPO, EASE_OUT_CUBIC, EASE_IN_QUAD, EASE_OUT_QUAD, MONTH_NAMES, PORTRAIT_TRANSFORM, PROTON_INTERFACE, ORIENTATIONS, DNS_AUTO_ICON, DNS_PROVIDER_ICON, DNS_PROVIDERS, sameSet, pickV4, formatNotifTime, hslaToRgba, classifyDns, formatRefresh, describeDisplays, buildMonitorsRequest} from './panels-shared.js';

const EASE_OUT_QUART = Clutter.AnimationMode.EASE_OUT_QUART;

// Quick settings view morph (full <-> compact, main <-> sub-panel).
const MORPH_MS = 280;
const MORPH_SCALE_MIN = 0.75;
const MORPH_SCALE_MAX = 1.35;
const MORPH_TRANSITIONS = ['forward', 'back', 'fade'];
const SHEET_MS = 220;

export class PanelCoreMixin {
    enable() {
        this._eventSource = new DBusEventSource();
        this._eventSourceId = this._eventSource.connect('changed', () => {
            if (this._activeKind === 'calendar')
                this.open('calendar');
        });
        this._backdrop = new St.Widget({
            reactive: true,
            visible: false,
            style: 'background-color: transparent;',
        });
        this._backdrop.connect('button-press-event', (_actor, event) => {
            const target = global.stage.get_event_actor(event);
            if (this._container?.contains(target))
                return Clutter.EVENT_PROPAGATE;
            const [x, y] = event.get_coords();
            const kind = this._triggerAt(x, y);
            if (kind && kind !== this._activeKind)
                this.open(kind);
            else
                this.close();
            return Clutter.EVENT_STOP;
        });
        this._backdrop.connect('key-press-event', (_actor, event) => {
            if (event.get_key_symbol() !== Clutter.KEY_Escape)
                return Clutter.EVENT_PROPAGATE;
            if (this._activeKind === 'quick-settings' && this._qsView) {
                this._leaveMini();
                return Clutter.EVENT_STOP;
            }
            this.close();
            return Clutter.EVENT_STOP;
        });

        this._container = new St.Bin({
            style_class: 'oneui-panel-host',
            visible: false,
            reactive: true,
            opacity: 0,
        });
        this._backdrop.add_child(this._container);
        Main.layoutManager.addTopChrome(this._backdrop);
        this._artCancellable = new Gio.Cancellable();
        this._probeDdc();
        this._loadPrefs();
        this._qsCompact = this._settings.get_boolean('qs-compact');
        this._restoreModes();

        const layoutKeys = ['qs-tile-order', 'qs-tiles-hidden', 'qs-compact-tiles'];
        this._settingsId = this._settings.connect('changed', (_s, key) => {
            const onMainView = this._activeKind === 'quick-settings' && !this._qsView;
            if (key === 'panel-device-name' && onMainView) {
                this.open('quick-settings');
            } else if (key === 'qs-compact') {
                const next = this._settings.get_boolean('qs-compact');
                if (next === this._qsCompact)
                    return;
                this._qsCompact = next;
                if (onMainView) {
                    this._pendingTransition = 'fade';
                    this.open('quick-settings');
                }
            } else if (layoutKeys.includes(key) && onMainView) {
                this.open('quick-settings');
            }
        });

        this._nmCancellable = new Gio.Cancellable();
        NM.Client.new_async(this._nmCancellable, (_obj, res) => {
            try {
                const client = NM.Client.new_finish(res);
                if (this._container)
                    this._nm = client;
                else
                    client.run_dispose?.();
            } catch (e) {
                log(`One UI could not reach NetworkManager: ${e.message}`);
            }
        });
    }

    disable() {
        this.close(true);
        this._releaseModalGrab();
        this._clearModeTimer();
        this._unwatchBanners();
        this._onModesChanged = null;
        // Not saved: the persisted state is what lets Keep awake come back after a reload.
        this._keepAwakeWanted = false;
        this._releaseInhibit();
        this._untrackAudio();
        this._floatClear();
        this._mediaListeners.clear();
        if (this._settingsId) {
            this._settings?.disconnect(this._settingsId);
            this._settingsId = 0;
        }
        this._ddcCancellable?.cancel();
        this._ddcCancellable = null;
        this._artCancellable?.cancel();
        this._artCancellable = null;
        this._ddc = null;
        this._nmCancellable?.cancel();
        this._nmCancellable = null;
        try {
            this._nm?.run_dispose?.();
        } catch (e) {
            // Already gone.
        }
        this._nm = null;
        this._qsView = null;
        this._triggers.clear();
        this._expandedNotifGroups.clear();
        this._gsettingsCache.clear();
        if (this._eventSource) {
            if (this._eventSourceId)
                this._eventSource.disconnect(this._eventSourceId);
            this._eventSource.destroy();
            this._eventSource = null;
            this._eventSourceId = 0;
        }
        if (this._container) {
            this._container.destroy();
            this._container = null;
        }
        if (this._backdrop) {
            Main.layoutManager.removeChrome(this._backdrop);
            this._backdrop.destroy();
            this._backdrop = null;
        }
        this._settings = null;
        this._onOsd = null;
        this._getActiveMedia = null;
    }

    _gsettings(schema) {
        let s = this._gsettingsCache.get(schema);
        if (!s) {
            s = new Gio.Settings({schema_id: schema});
            this._gsettingsCache.set(schema, s);
        }
        return s;
    }

    toggle(kind, anchorActor) {
        if (this._activeKind === kind) {
            this.close();
            return;
        }
        this.open(kind, anchorActor);
    }

    open(kind, anchorActor = null) {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || !this._container)
            return;
        if (kind !== 'quick-settings')
            this._qsView = null;

        const refresh = this._activeKind === kind && this._container.visible;
        const transition = this._pendingTransition;
        this._pendingTransition = null;
        this._activeKind = kind;
        if (!refresh) {
            this._anchor?.remove_style_pseudo_class('active');
            this._anchor = anchorActor ?? this._triggers.get(kind) ?? null;
        }
        this._anchor?.add_style_pseudo_class('active');
        this._backdrop.set_size(monitor.width, monitor.height);
        this._backdrop.set_position(monitor.x, monitor.y);
        this._backdrop.show();

        if (kind === 'quick-settings' && this._ddc?.state === 'unavailable')
            this._probeDdc();

        this._clearGhost();
        const animOn = this._animationsOn();
        const oldContent = refresh ? this._container.get_child() : null;
        const from = oldContent?.mapped
            ? {
                x: this._container.x,
                y: this._container.y,
                w: Math.round(oldContent.width),
                h: Math.round(oldContent.height),
            }
            : null;
        const prevView = this._shownView ?? null;
        const keepOld = Boolean(from) && from.w > 0 && from.h > 0 && animOn &&
            kind === 'quick-settings' && MORPH_TRANSITIONS.includes(transition);
        const dismissing = keepOld && Boolean(this._underlay) && transition === 'back' && !this._qsView;

        const content = this._buildPanelContent(kind);
        this._shownView = kind === 'quick-settings' ? this._qsView : null;

        // The dimmed parent only lives while a sub-panel is on top of it.
        if (!dismissing && !this._qsView)
            this._clearSheet();
        else if (this._underlay && this._qsView)
            content.add_style_class_name('oneui-panel-sheet');

        if (keepOld)
            this._container.set_child(content);
        else
            this._setContent(content);

        const topOffset = Main.panel.height + 10;
        const margin = 16;
        const width = kind === 'calendar'
            ? 316
            : (this._qsCompact && !this._qsView && kind === 'quick-settings' ? 364 : 396);
        content.set_width(width);

        const x = kind === 'calendar'
            ? margin
            : monitor.width - width - margin;

        if (refresh) {
            this._container.remove_all_transitions();
            this._container.set({
                visible: true,
                x: Math.round(x),
                y: topOffset,
                opacity: 255,
                scale_x: 1,
                scale_y: 1,
            });
            if (keepOld) {
                const [, naturalH] = content.get_preferred_height(width);
                const toH = Math.max(Math.ceil(naturalH), 1);
                if (dismissing) {
                    this._dismissSheet(oldContent, content, from, width, toH);
                } else if (transition === 'forward' && this._qsView && !prevView &&
                    !this._underlay && width <= from.w && toH < from.h) {
                    this._presentSheet(oldContent, content, from);
                } else {
                    this._morphContent(oldContent, content, transition, from, width);
                }
            } else if (kind === 'quick-settings' && !animOn && MORPH_TRANSITIONS.includes(transition)) {
                // System animations are off: swap instantly.
            } else if (transition === 'forward' || transition === 'back') {
                content.set({opacity: 0, translation_x: transition === 'forward' ? 28 : -28});
                content.ease({opacity: 255, translation_x: 0, duration: 220, mode: EASE_OUT_CUBIC});
            } else if (transition === 'fade') {
                content.set({opacity: 0, translation_y: -6});
                content.ease({opacity: 255, translation_y: 0, duration: 190, mode: EASE_OUT_CUBIC});
            }
            return;
        }

        this._container.remove_all_transitions();
        this._container.set_pivot_point(0.5, 0);
        this._container.set({
            visible: true,
            x: Math.round(x),
            y: topOffset - 18,
            opacity: 0,
            scale_x: 0.94,
            scale_y: 0.94,
        });
        if (!this._modalGrab) {
            try {
                this._modalGrab = Main.pushModal(this._backdrop, {
                    actionMode: Shell.ActionMode.POPUP,
                });
                this._backdrop.grab_key_focus();
            } catch (e) {
                log(`One UI panel could not take a modal grab: ${e.message}`);
            }
        }
        this._container.ease({
            y: topOffset,
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            duration: 260,
            mode: EASE_OUT_CUBIC,
        });
        this._staggerChildren(content);
    }

    close(instant = false) {
        if (!this._container)
            return;
        this._clearGhost();
        this._floatClear();
        this._releaseModalGrab();
        if (this._activeKind === null)
            return;
        this._activeKind = null;
        this._qsView = null;
        this._shownView = null;
        this._anchor?.remove_style_pseudo_class('active');
        this._anchor = null;

        this._container.remove_all_transitions();
        if (instant) {
            this._clearSheet();
            this._backdrop?.hide();
            this._container.hide();
            this._container.set({scale_x: 1, scale_y: 1});
            this._setContent(null);
            return;
        }
        for (const actor of [this._underlay, this._scrim]) {
            if (!actor)
                continue;
            actor.remove_all_transitions();
            actor.reactive = false;
            actor.set_pivot_point(0.5, 0);
            actor.ease({
                opacity: 0,
                y: actor.y - 14,
                scale_x: 0.95,
                scale_y: 0.95,
                duration: 180,
                mode: EASE_IN_QUAD,
            });
        }
        this._container.set_pivot_point(0.5, 0);
        this._container.ease({
            opacity: 0,
            y: this._container.y - 14,
            scale_x: 0.95,
            scale_y: 0.95,
            duration: 180,
            mode: EASE_IN_QUAD,
            onComplete: () => {
                if (this._activeKind === null && this._container) {
                    this._clearSheet();
                    this._backdrop?.hide();
                    this._container.hide();
                    this._container.set({scale_x: 1, scale_y: 1});
                    this._setContent(null);
                }
            },
        });
    }

    _clearGhost() {
        const ghost = this._ghost;
        this._ghost = null;
        if (!ghost)
            return;
        try {
            ghost.remove_all_transitions();
            ghost.destroy();
        } catch (e) {
            // Already gone.
        }
    }

    _clearSheet() {
        for (const key of ['_underlay', '_scrim']) {
            const actor = this[key];
            this[key] = null;
            if (!actor)
                continue;
            try {
                actor.remove_all_transitions();
                actor.destroy();
            } catch (e) {
                // Already gone.
            }
        }
    }

    // Quick settings -> a smaller sub-panel: the parent stays where it is, dimmed, and the
    // sub-panel is drawn over it. Clicking the dimmed parent goes back.
    _presentSheet(under, content, from) {
        this._clearSheet();
        under.remove_all_transitions();
        under.get_parent()?.remove_child(under);
        under.reactive = false;
        this._backdrop.insert_child_below(under, this._container);
        under.set({x: from.x, y: from.y, width: from.w, height: from.h});

        const scrim = new St.Widget({style_class: 'oneui-panel-scrim', reactive: true, opacity: 0});
        scrim.set({x: from.x, y: from.y, width: from.w, height: from.h});
        scrim.connect('button-press-event', () => {
            this._leaveMini();
            return Clutter.EVENT_STOP;
        });
        this._backdrop.insert_child_above(scrim, under);
        this._underlay = under;
        this._scrim = scrim;
        scrim.ease({opacity: 255, duration: SHEET_MS, mode: EASE_OUT_QUAD});

        content.add_style_class_name('oneui-panel-sheet');
        content.remove_all_transitions();
        content.set_pivot_point(0.5, 0);
        content.set({opacity: 0, scale_x: 0.94, scale_y: 0.94, translation_y: 14});
        content.ease({opacity: 255, duration: 160, mode: EASE_OUT_QUAD});
        content.ease({
            scale_x: 1,
            scale_y: 1,
            translation_y: 0,
            duration: SHEET_MS + 40,
            mode: EASE_OUT_CUBIC,
        });
    }

    // Sub-panel -> parent: a fresh parent card takes the stale one's place under the scrim,
    // the scrim fades away, and the sub-panel shrinks out on top.
    _dismissSheet(sub, content, from, toW, toH) {
        const scrim = this._scrim;
        const under = this._underlay;
        this._underlay = null;
        this._scrim = null;
        if (under) {
            under.remove_all_transitions();
            under.destroy();
        }

        if (scrim) {
            scrim.remove_all_transitions();
            scrim.reactive = false;
            scrim.set({x: this._container.x, y: this._container.y, width: toW, height: toH});
            this._backdrop.set_child_above_sibling(scrim, this._container);
            scrim.ease({
                opacity: 0,
                duration: SHEET_MS,
                mode: EASE_OUT_QUAD,
                onComplete: () => scrim.destroy(),
            });
        }

        sub.remove_all_transitions();
        sub.get_parent()?.remove_child(sub);
        sub.reactive = false;
        this._backdrop.insert_child_above(sub, scrim ?? this._container);
        sub.set({x: from.x, y: from.y, width: from.w, height: from.h});
        sub.set_pivot_point(0.5, 0);
        this._ghost = sub;
        sub.ease({opacity: 0, duration: 150, mode: EASE_IN_QUAD});
        sub.ease({
            scale_x: 0.95,
            scale_y: 0.95,
            translation_y: 10,
            duration: 180,
            mode: EASE_IN_QUAD,
            onComplete: () => {
                if (this._ghost === sub)
                    this._clearGhost();
            },
        });
    }

    // Keeps the outgoing card alive underneath the new one and morphs between the two.
    // Both cards are scaled toward each other's size (pivot on the top-right corner, where
    // the panel is anchored) while they cross-fade, so the card never snaps to a new size.
    // 'forward' / 'back' also push the card contents sideways; 'fade' (full <-> compact) doesn't.
    _morphContent(old, content, transition, from, toW) {
        const [, naturalH] = content.get_preferred_height(toW);
        const toH = Math.max(Math.ceil(naturalH), 1);
        const clamp = v => Math.min(Math.max(v, MORPH_SCALE_MIN), MORPH_SCALE_MAX);
        const dir = transition === 'forward' ? 1 : transition === 'back' ? -1 : 0;

        // Outgoing card: frozen at its old geometry, below the new one.
        old.remove_all_transitions();
        old.get_parent()?.remove_child(old);
        old.reactive = false;
        this._backdrop.insert_child_below(old, this._container);
        old.set({x: from.x, y: from.y, width: from.w, height: from.h});
        old.set_pivot_point(1, 0);
        this._ghost = old;

        old.ease({
            scale_x: clamp(toW / from.w),
            scale_y: clamp(toH / from.h),
            duration: MORPH_MS,
            mode: EASE_OUT_QUART,
        });
        old.ease({
            opacity: 0,
            duration: 110,
            delay: 80,
            mode: EASE_IN_QUAD,
            onComplete: () => {
                if (this._ghost === old)
                    this._clearGhost();
            },
        });
        if (dir) {
            for (const child of old.get_children())
                child.ease({translation_x: -dir * 12, duration: 150, mode: EASE_IN_QUAD});
        }

        // Incoming card: starts at the old size and settles into its own.
        content.remove_all_transitions();
        content.set_pivot_point(1, 0);
        content.set({
            opacity: 0,
            scale_x: clamp(from.w / toW),
            scale_y: clamp(from.h / toH),
        });
        content.ease({opacity: 255, duration: 150, delay: 30, mode: EASE_OUT_QUAD});
        content.ease({scale_x: 1, scale_y: 1, duration: MORPH_MS, mode: EASE_OUT_QUART});
        if (dir) {
            for (const child of content.get_children()) {
                child.set({translation_x: dir * 16});
                child.ease({translation_x: 0, duration: 240, delay: 40, mode: EASE_OUT_CUBIC});
            }
        }
    }

    _setContent(content) {
        const old = this._container.get_child();
        this._container.set_child(content);
        old?.destroy();
    }

    _releaseModalGrab() {
        if (!this._modalGrab)
            return;
        try {
            Main.popModal(this._modalGrab);
        } catch (e) {
            log(`One UI panel modal grab release failed: ${e.message}`);
        }
        this._modalGrab = null;
    }

    registerTrigger(kind, actor) {
        this._triggers.set(kind, actor);
    }

    unregisterTrigger(kind) {
        this._triggers.delete(kind);
    }

    _triggerAt(x, y) {
        for (const [kind, actor] of this._triggers) {
            try {
                if (!actor?.visible)
                    continue;
                const [ax, ay] = actor.get_transformed_position();
                const [w, h] = actor.get_transformed_size();
                if (x >= ax && x <= ax + w && y >= ay && y <= ay + h)
                    return kind;
            } catch (e) {
                // Actor already destroyed.
            }
        }
        return null;
    }

    _openSettings(...pages) {
        this.close(true);
        this._runCommand(['gnome-control-center', ...pages]);
    }

    // mode 0 opens the screenshot UI, 1 opens it ready to record (the Shell's UIMode values).
    _openScreenshot(mode = 0) {
        this.close(true);
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            try {
                Main.screenshotUI?.open(mode)?.catch?.(e => log(`One UI screenshot failed: ${e.message}`));
            } catch (e) {
                log(`One UI screenshot failed: ${e.message}`);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _readDmi(file) {
        try {
            const [ok, bytes] = GLib.file_get_contents(`/sys/class/dmi/id/${file}`);
            return ok ? new TextDecoder().decode(bytes).trim() : '';
        } catch (e) {
            return '';
        }
    }

    // ---- Monitor brightness over DDC/CI ------------------------------------------

    _ddcRun(argv, callback) {
        let proc = null;
        try {
            proc = Gio.Subprocess.new(
                argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            callback(false, '');
            return;
        }
        proc.communicate_utf8_async(null, this._ddcCancellable, (p, res) => {
            let ok = false;
            let out = '';
            try {
                const [, stdout] = p.communicate_utf8_finish(res);
                ok = p.get_successful();
                out = stdout ?? '';
            } catch (e) {
                // Cancelled or failed.
            }
            callback(ok, out);
        });
    }

    _probeDdc() {
        this._ddcCancellable = new Gio.Cancellable();
        const ddc = {state: 'probing', bus: null, value: 50, max: 100, busy: false, pending: null};
        this._ddc = ddc;
        const fail = () => {
            if (this._ddc === ddc)
                ddc.state = 'unavailable';
        };

        this._ddcRun(['ddcutil', '--brief', 'detect'], (ok, out) => {
            if (this._ddc !== ddc)
                return;
            const block = ok
                ? out.split(/\n\s*\n/).find(b => /^Display\s+\d+/m.test(b) && /\/dev\/i2c-\d+/.test(b))
                : null;
            const bus = block?.match(/\/dev\/i2c-(\d+)/)?.[1];
            if (!bus) {
                fail();
                return;
            }
            this._ddcRun(['ddcutil', '--bus', bus, '--brief', 'getvcp', '10'], (ok2, out2) => {
                if (this._ddc !== ddc)
                    return;
                const m = ok2 ? out2.match(/VCP\s+10\s+C\s+(\d+)\s+(\d+)/) : null;
                if (!m) {
                    fail();
                    return;
                }
                ddc.bus = bus;
                ddc.value = parseInt(m[1], 10);
                ddc.max = parseInt(m[2], 10) || 100;
                ddc.state = 'ready';
            });
        });
    }

    _setDdcBrightness(fraction) {
        const ddc = this._ddc;
        if (!ddc || ddc.state !== 'ready')
            return;
        ddc.pending = Math.round(fraction * ddc.max);
        if (ddc.busy)
            return;
        const next = () => {
            if (this._ddc !== ddc || ddc.pending === null) {
                ddc.busy = false;
                return;
            }
            const value = ddc.pending;
            ddc.pending = null;
            ddc.busy = true;
            ddc.value = value;
            this._ddcRun(
                ['ddcutil', '--bus', ddc.bus, '--noverify', 'setvcp', '10', String(value)],
                () => next());
        };
        next();
    }

    // ---- Orientation & DisplayConfig ---------------------------------------------

    _callDisplayConfig(method, params, callback) {
        Gio.DBus.session.call(
            'org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig', method, params, null,
            Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                try {
                    callback(conn.call_finish(res));
                } catch (e) {
                    log(`One UI ${method} failed: ${e.message}`);
                    callback(null);
                }
            });
    }

    _getDisplayState(callback) {
        this._callDisplayConfig('GetCurrentState', null,
            reply => callback(reply ? reply.recursiveUnpack() : null));
    }

    _applyDisplayChange(change) {
        this._getDisplayState(state => {
            if (!this._container)
                return;
            const wanted = state && typeof change === 'function' ? change(state) : change;
            const request = state && wanted ? buildMonitorsRequest(state, wanted) : null;
            if (!request) {
                this._openSettings('display');
                return;
            }
            const toVariants = dict => Object.fromEntries(
                Object.entries(dict).map(([key, [type, value]]) => [key, new GLib.Variant(type, value)]));
            const logical = request.logical.map(([x, y, scale, transform, primary, outputs]) => [
                x, y, scale, transform, primary,
                outputs.map(([connector, mode, props]) => [connector, mode, toVariants(props)]),
            ]);
            this.close(true);
            this._callDisplayConfig('ApplyMonitorsConfig', new GLib.Variant(
                '(uua(iiduba(ssa{sv}))a{sv})',
                [request.serial, 2, logical, toVariants(request.config)]), () => {});
        });
    }

    _toggleOrientation() {
        this._applyDisplayChange(state => {
            const transform = state[2][0]?.[3];
            return {transform: transform === 0 ? PORTRAIT_TRANSFORM : 0};
        });
    }

    // ---- Proton VPN --------------------------------------------------------------

    _findProtonVpnApp() {
        return Gio.AppInfo.get_all().find(
            app => /proton[ ._-]?vpn/i.test(`${app.get_display_name()} ${app.get_id()}`)) ?? null;
    }

    _openProtonVpn(app) {
        if (!app) {
            this._openSettings('network');
            return;
        }
        this.close(true);
        try {
            app.launch([], global.create_app_launch_context(0, -1));
        } catch (e) {
            log(`One UI could not open Proton VPN: ${e.message}`);
        }
    }
}
