// One UI panel manager methods grouped by concern; state stays on OneUIPanelManager.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import NM from 'gi://NM';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';
import {DBusEventSource} from 'resource:///org/gnome/shell/ui/calendar.js';
import {PRESS, formatPosition, OBJECT_PATH, EASE_OUT_EXPO, EASE_OUT_CUBIC, EASE_IN_QUAD, EASE_OUT_QUAD, MONTH_NAMES, PORTRAIT_TRANSFORM, PROTON_INTERFACE, ORIENTATIONS, DNS_AUTO_ICON, DNS_PROVIDER_ICON, DNS_PROVIDERS, sameSet, pickV4, formatNotifTime, hslaToRgba, classifyDns, formatRefresh, describeDisplays, buildMonitorsRequest} from './panels-shared.js';
import {resolveTiles} from './tiles.js';
import {MPRIS_PATH, MPRIS_ROOT_IFACE, MPRIS_PLAYER_IFACE} from './island-constants.js';

// Extra curves used only by this file's animations.
const EASE_OUT_QUART = Clutter.AnimationMode.EASE_OUT_QUART;
const EASE_OUT_BACK = Clutter.AnimationMode.EASE_OUT_BACK;

export class QuickSettingsMixin {
    _buildPanelContent(kind) {
        if (kind === 'calendar')
            return this._buildCalendarPanel();
        if (kind === 'notifications')
            return this._buildNotificationsPanel();
        return this._buildQuickSettingsPanel();
    }

    _buildHeaderRow(kind, {onPower = null} = {}) {
        const row = new St.BoxLayout({style_class: 'oneui-panel-header'});

        let twelve = false;
        try {
            twelve = this._gsettings('org.gnome.desktop.interface')
                .get_string('clock-format') === '12h';
        } catch (e) {
            // Fall back to 24h.
        }
        const now = GLib.DateTime.new_now_local();
        const clockBox = new St.BoxLayout({style_class: 'oneui-header-clock-box'});
        clockBox.add_child(new St.Label({
            style_class: 'oneui-header-time',
            text: now.format(twelve ? '%-I:%M' : '%H:%M'),
            y_align: Clutter.ActorAlign.CENTER,
        }));
        clockBox.add_child(new St.Label({
            style_class: 'oneui-header-date',
            text: now.format('%a, %b %-d'),
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const clockBtn = new St.Button({
            style_class: 'oneui-header-clock',
            child: clockBox,
            y_align: Clutter.ActorAlign.CENTER,
        });
        clockBtn.connect('clicked', () => this.open('calendar'));
        this._attachPressFeedback(clockBtn, PRESS.TILE);
        this._attachTooltip(clockBtn, 'Calendar');
        row.add_child(clockBtn);
        row.add_child(new St.Widget({x_expand: true}));

        // `secondary` runs on right-click. `tip` may be a function so it stays current.
        const makeAction = (iconName, tip, callback, secondary = null) => {
            const btn = new St.Button({
                style_class: 'oneui-header-icon-btn',
                child: new St.Icon({icon_name: iconName, icon_size: 16}),
                button_mask: secondary
                    ? St.ButtonMask.ONE | St.ButtonMask.THREE
                    : St.ButtonMask.ONE,
            });
            btn.connect('clicked', (_b, which) => {
                if (which === Clutter.BUTTON_SECONDARY && secondary)
                    secondary(btn);
                else
                    callback(btn);
            });
            this._attachPressFeedback(btn, PRESS.ICON);
            this._attachTooltip(btn, tip);
            row.add_child(btn);
            return btn;
        };

        if (kind === 'notifications') {
            const schema = 'org.gnome.desktop.notifications';
            const bannersOn = () => this._getGSettingBool(schema, 'show-banners');
            makeAction(
                bannersOn() ? 'notifications-symbolic' : 'notifications-disabled-symbolic',
                () => bannersOn() ? 'Hide banners' : 'Show banners',
                btn => {
                    this._setGSettingBool(schema, 'show-banners', !bannersOn());
                    this._setIcon(btn.child, bannersOn() ? 'notifications-symbolic' : 'notifications-disabled-symbolic');
                    this._pulseActor(btn.child);
                });
            makeAction('preferences-system-symbolic', 'Notification settings',
                () => this._openSettings('notifications'));
            return row;
        }

        if (kind === 'quick-settings') {
            makeAction(
                this._qsCompact ? 'view-fullscreen-symbolic' : 'view-restore-symbolic',
                () => this._qsCompact ? 'Full view' : 'Compact view',
                () => {
                    this._qsCompact = !this._qsCompact;
                    this._settings?.set_boolean('qs-compact', this._qsCompact);
                    this._pendingTransition = 'fade';
                    this.open('quick-settings');
                });
        }

        makeAction('system-lock-screen-symbolic', 'Lock screen', () => {
            this.close(true);
            SystemActions.getDefault().activateLockScreen?.();
        });
        makeAction('system-shutdown-symbolic', 'Power options', btn => {
            if (onPower) {
                onPower(btn);
                return;
            }
            this.close(true);
            SystemActions.getDefault().activatePowerOff();
        });
        makeAction('preferences-system-symbolic', 'Settings (right-click: extension settings)',
            () => this._openSettings(),
            () => this._openExtensionPrefs());
        return row;
    }

    _openExtensionPrefs() {
        this.close(true);
        this._runCommand(['gnome-extensions', 'prefs', 'floatdeck@iroddyan']);
    }

    _buildPowerRow() {
        const row = new St.BoxLayout({style_class: 'oneui-power-row', x_expand: true});
        const actions = SystemActions.getDefault();
        for (const [label, run] of [
            ['Suspend', () => actions.activateSuspend?.()],
            ['Restart', () => actions.activateRestart?.()],
            ['Log out', () => actions.activateLogout?.()],
            ['Power off', () => actions.activatePowerOff()],
        ]) {
            const btn = new St.Button({style_class: 'oneui-footer-pill', label, x_expand: true});
            btn.connect('clicked', () => {
                this.close(true);
                run();
            });
            this._attachPressFeedback(btn, PRESS.TILE);
            row.add_child(btn);
        }
        return row;
    }

    _buildDeviceCard() {
        const customName = this._settings?.get_string('panel-device-name')?.trim();
        const hardware = customName || [this._readDmi('sys_vendor'), this._readDmi('product_name')]
            .filter(Boolean).join(' ');
        const system = GLib.get_os_info('PRETTY_NAME') ?? '';

        const inner = new St.BoxLayout({x_expand: true, style_class: 'oneui-device-inner'});
        const meta = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        meta.add_child(new St.Label({style_class: 'oneui-tile-title', text: hardware || 'This computer'}));
        meta.add_child(new St.Label({style_class: 'oneui-tile-sub', text: system}));
        inner.add_child(meta);

        // Display settings live next to the brightness slider, so only network is here.
        const buttons = new St.BoxLayout({style_class: 'oneui-device-actions'});
        const networkBtn = new St.Button({
            style_class: 'oneui-small-circle-btn',
            child: new St.Icon({icon_name: 'preferences-system-network-symbolic', icon_size: 15}),
        });
        networkBtn.connect('clicked', () => this._openSettings('network'));
        this._attachPressFeedback(networkBtn, PRESS.ICON);
        this._attachTooltip(networkBtn, 'Network settings');
        buttons.add_child(networkBtn);
        inner.add_child(buttons);

        const card = new St.Button({
            style_class: 'oneui-device-card',
            child: inner,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        card.connect('clicked', () => this._showMini('about'));
        this._attachPressFeedback(card, PRESS.CARD);
        return card;
    }

    _getGSettingBool(schema, key) {
        try {
            return this._gsettings(schema).get_boolean(key);
        } catch (e) {
            return false;
        }
    }

    _setGSettingBool(schema, key, val) {
        try {
            this._gsettings(schema).set_boolean(key, val);
        } catch (e) {
            // Unavailable.
        }
    }

    _isDarkMode() {
        try {
            return this._gsettings('org.gnome.desktop.interface')
                .get_string('color-scheme') === 'prefer-dark';
        } catch (e) {
            return true;
        }
    }

    _toggleDarkMode() {
        try {
            const s = this._gsettings('org.gnome.desktop.interface');
            const next = s.get_string('color-scheme') === 'prefer-dark' ? 'default' : 'prefer-dark';
            s.set_string('color-scheme', next);
            return next === 'prefer-dark';
        } catch (e) {
            return false;
        }
    }

    _runCommand(argv) {
        try {
            Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
        } catch (e) {
            // Ignore missing CLI.
        }
    }

    _findQuickToggle(quickSettings, names) {
        const roots = [quickSettings?.menu?._grid].filter(Boolean);
        const visited = new Set();
        const pending = [...roots];
        while (pending.length > 0) {
            const actor = pending.pop();
            if (!actor || visited.has(actor))
                continue;
            visited.add(actor);
            const title = String(actor.title ?? actor.label ?? '').toLowerCase();
            if (typeof actor.checked === 'boolean' && names.some(name => title.includes(name)))
                return actor;
            try {
                pending.push(...(actor.get_children?.() ?? []));
            } catch (e) {
                // Some Shell actors do not expose child traversal.
            }
        }
        return null;
    }

    _clickQuickToggle(toggle, checked) {
        if (toggle && Boolean(toggle.checked) !== checked)
            toggle.emit('clicked', 1);
    }

    _buildBluetoothTile(btToggle) {
        const btChecked = Boolean(btToggle?.checked);
        return this._buildPillTile(
            'bluetooth-active-symbolic',
            'Bluetooth',
            btToggle?.subtitle || (btChecked ? 'On' : 'Off'),
            btChecked,
            active => {
                if (btToggle)
                    this._clickQuickToggle(btToggle, active);
                else
                    this._runCommand(['rfkill', active ? 'unblock' : 'block', 'bluetooth']);
            },
            {
                subtitleFor: active => active ? (btToggle?.subtitle || 'On') : 'Off',
                open: () => this._showMini('bluetooth'),
                secondary: () => this._openSettings('bluetooth'),
            });
    }

    _buildWifiTile(wifiToggle) {
        const wifiChecked = Boolean(wifiToggle?.checked);
        return this._buildPillTile(
            'network-wireless-symbolic',
            'Wi-Fi',
            wifiChecked ? (wifiToggle?.subtitle || 'Connected') : 'Off',
            wifiChecked,
            active => this._setWifi(active),
            {
                subtitleFor: active => active ? (wifiToggle?.subtitle || 'On') : 'Off',
                open: () => this._showMini('wifi'),
                secondary: () => this._openSettings('wifi'),
            });
    }

    _buildEthernetTile(eth, wiredToggle) {
        const ethOn = eth ? eth.active : Boolean(wiredToggle?.checked);
        const ethText = eth
            ? eth.text
            : (wiredToggle ? (wiredToggle.checked ? 'Connected' : 'Disconnected') : 'Unavailable');
        return this._buildPillTile(
            'network-wired-symbolic', 'Ethernet', ethText, ethOn,
            active => this._setEthernet(active),
            {
                subtitleFor: active => active ? 'Connecting…' : 'Disconnected',
                open: () => this._showMini('ethernet'),
                secondary: () => this._openSettings('network'),
            });
    }

    _buildDnsTile() {
        const dns = this._dnsState();
        const dnsOn = Boolean(dns && dns.mode !== 'auto');
        return this._buildPillTile(
            dnsOn ? DNS_PROVIDER_ICON : DNS_AUTO_ICON,
            'DNS',
            dns ? (pickV4(dns.servers) || 'Automatic') : 'Unavailable',
            dnsOn,
            active => this._setDns(active ? this._preferredDnsProvider() : null, () => {
                if (this._activeKind === 'quick-settings' && !this._qsView)
                    this.open('quick-settings');
            }),
            {
                iconFor: active => active ? DNS_PROVIDER_ICON : DNS_AUTO_ICON,
                subtitleFor: active => active
                    ? this._preferredDnsProvider().v4[0]
                    : (this._dnsAutoAddr || 'Automatic'),
                open: () => this._showMini('dns'),
                secondary: () => this._openSettings('network'),
            });
    }

    // Every Quick Settings tile by id. Which ones show, and in what order, comes from the
    // qs-tile-* settings (see tiles.js and the prefs window).
    _quickToggleSpecs() {
        const vpnUp = GLib.file_test(PROTON_INTERFACE, GLib.FileTest.EXISTS);
        const vpnApp = this._findProtonVpnApp();
        const dnd = this._modeStatus('dnd');
        const awake = this._modeStatus('awake');

        return new Map([
            ['dark', {
                icon: 'weather-clear-night-symbolic',
                label: 'Dark mode',
                get: () => this._isDarkMode(),
                set: () => this._toggleDarkMode(),
                open: () => this._showMini('appearance'),
                secondary: () => this._openSettings('appearance'),
            }],
            ['nightlight', {
                icon: 'night-light-symbolic',
                label: 'Night Light',
                get: () => this._getGSettingBool('org.gnome.settings-daemon.plugins.color', 'night-light-enabled'),
                set: v => this._setGSettingBool('org.gnome.settings-daemon.plugins.color', 'night-light-enabled', v),
                open: () => this._showMini('nightlight'),
                secondary: () => this._openSettings('display'),
            }],
            ['dnd', {
                icon: 'notifications-disabled-symbolic',
                label: 'Do not disturb',
                subtitle: dnd.text,
                subtitleFor: on => on ? 'On' : 'Off',
                get: () => this._dndOn(),
                set: v => this._setDnd(v),
                open: () => this._showMini('dnd'),
                secondary: () => this._openSettings('notifications'),
            }],
            ['awake', {
                icon: 'changes-prevent-symbolic',
                label: 'Keep awake',
                subtitle: awake.text,
                subtitleFor: on => on ? 'On' : 'Off',
                get: () => Boolean(this._keepAwakeWanted),
                set: v => this._setKeepAwake(v),
                open: () => this._showMini('awake'),
                secondary: () => this._openSettings('power'),
            }],
            ['orientation', {
                icon: 'object-rotate-left-symbolic',
                label: 'Orientation',
                subtitle: '…',
                action: () => this._toggleOrientation(),
                open: () => this._showMini('orientation'),
                secondary: () => this._openSettings('display'),
                onBuilt: update => this._getDisplayState(state => {
                    const transform = state?.[2].find(m => m[4])?.[3];
                    if (transform === undefined) {
                        update({subtitle: 'Unavailable'});
                        return;
                    }
                    const portrait = transform % 2 === 1;
                    update({subtitle: portrait ? 'Portrait' : 'Landscape', active: portrait});
                }),
            }],
            ['vpn', {
                icon: 'network-vpn-symbolic',
                label: 'VPN',
                subtitle: vpnUp ? 'Connected' : vpnApp ? 'Off' : 'App not found',
                get: () => vpnUp,
                action: () => this._openProtonVpn(vpnApp),
                secondary: () => this._openSettings('network'),
            }],
            ['screenshot', {
                icon: 'camera-photo-symbolic',
                label: 'Screenshot',
                action: () => this._openScreenshot(0),
            }],
            ['record', {
                icon: 'media-record-symbolic',
                label: 'Screen record',
                // The Shell reports whether screencasting works; hide the tile when it does not.
                available: () => Main.screenshotUI?._screencastSupported !== false,
                action: () => this._openScreenshot(1),
            }],
        ]);
    }

    _tileLayout() {
        return resolveTiles(
            this._settings.get_strv('qs-tile-order'),
            this._settings.get_strv('qs-tiles-hidden'),
            this._settings.get_strv('qs-compact-tiles'));
    }

    _buildQuickSettingsPanel() {
        if (this._qsView) {
            const mini = this._buildMiniView(this._qsView);
            if (mini)
                return mini;
            this._qsView = null;
        }
        const panel = new St.BoxLayout({
            style_class: 'oneui-panel',
            orientation: Clutter.Orientation.VERTICAL,
        });

        const powerRow = this._buildPowerRow();
        powerRow.visible = false;
        let powerShown = false;
        panel.add_child(this._buildHeaderRow('quick-settings', {
            onPower: btn => {
                powerShown = !powerShown;
                this._revealActor(powerRow, powerShown);
                this._restyle(btn, () => {
                    btn.style_class = powerShown
                        ? 'oneui-header-icon-btn oneui-header-icon-on'
                        : 'oneui-header-icon-btn';
                });
            },
        }));
        panel.add_child(powerRow);

        const qs = Main.panel.statusArea.quickSettings;
        const wifiToggle = this._findQuickToggle(qs, ['wi-fi', 'wifi', 'wireless']);
        const wiredToggle = this._findQuickToggle(qs, ['wired']);
        const btToggle = this._findQuickToggle(qs, ['bluetooth']);

        if (!this._qsCompact)
            panel.add_child(this._buildDeviceCard());

        const btTile = this._buildBluetoothTile(btToggle);
        const wifiTile = this._buildWifiTile(wifiToggle);
        const dualRow = new St.BoxLayout({style_class: 'oneui-dual-row'});
        if (this._qsCompact) {
            dualRow.add_child(btTile);
            dualRow.add_child(wifiTile);
            panel.add_child(dualRow);
        } else {
            // The live connection takes the top-row slot; the other one moves down.
            const eth = this._ethernetState();
            const ethTile = this._buildEthernetTile(eth, wiredToggle);
            const wiredLive = (eth ? eth.active : Boolean(wiredToggle?.checked)) &&
                !wifiToggle?.checked;
            const [first, second] = wiredLive ? [ethTile, wifiTile] : [wifiTile, ethTile];

            dualRow.add_child(btTile);
            dualRow.add_child(first);
            panel.add_child(dualRow);

            const netRow = new St.BoxLayout({style_class: 'oneui-dual-row'});
            netRow.add_child(second);
            netRow.add_child(this._buildDnsTile());
            panel.add_child(netRow);
        }

        if (!this._qsCompact)
            panel.add_child(this._buildMediaCard());

        const layout = this._tileLayout();
        const specs = this._quickToggleSpecs();
        const shown = (this._qsCompact ? layout.compact : layout.full)
            .map(id => specs.get(id))
            .filter(spec => spec && (!spec.available || spec.available()));

        if (shown.length > 0) {
            const gridBox = new St.BoxLayout({
                style_class: 'oneui-toggles-group',
                orientation: Clutter.Orientation.VERTICAL,
            });
            for (let i = 0; i < shown.length; i += 2) {
                const line = new St.BoxLayout({style_class: 'oneui-toggle-row'});
                line.layout_manager.homogeneous = true;
                for (const spec of shown.slice(i, i + 2))
                    line.add_child(this._buildQuickToggle(spec));
                gridBox.add_child(line);
            }
            panel.add_child(gridBox);
        }

        if (this._ddc?.state === 'ready')
            panel.add_child(this._buildBrightnessRow());
        panel.add_child(this._buildVolumeRow());

        if (!this._qsCompact) {
            const monitor = Main.layoutManager.primaryMonitor;
            const bottomRow = new St.BoxLayout({style_class: 'oneui-dual-row'});
            bottomRow.add_child(this._buildActionPill(
                'video-display-symbolic', 'Displays',
                monitor ? `${monitor.width} × ${monitor.height}` : 'Mirror / Extend',
                () => this._showMini('displays')));
            bottomRow.add_child(this._buildActionPill(
                'audio-speakers-symbolic', 'Sound', this._outputName(),
                () => this._showMini('sound')));
            panel.add_child(bottomRow);
        }

        return panel;
    }

    _buildMediaCard() {
        const card = new St.BoxLayout({
            style_class: 'oneui-media-card',
            orientation: Clutter.Orientation.VERTICAL,
        });
        const top = new St.BoxLayout({style_class: 'oneui-media-top', x_expand: true});
        const art = new St.Bin({style_class: 'oneui-media-art', y_align: Clutter.ActorAlign.CENTER});
        const meta = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const title = new St.Label({style_class: 'oneui-tile-title'});
        const artist = new St.Label({style_class: 'oneui-tile-sub'});
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        artist.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        meta.add_child(title);
        meta.add_child(artist);

        let activePlayer = null;
        const send = (iface, method) => {
            if (!activePlayer)
                return;
            Gio.DBus.session.call(
                activePlayer, MPRIS_PATH, iface,
                method, null, null, Gio.DBusCallFlags.NONE, -1, null, null);
        };

        const controls = new St.BoxLayout({style_class: 'oneui-media-controls', y_align: Clutter.ActorAlign.CENTER});
        const buttons = [];
        for (const [icon, method, tip] of [
            ['media-skip-backward-symbolic', 'Previous', 'Previous'],
            ['media-playback-start-symbolic', 'PlayPause', 'Play / pause'],
            ['media-skip-forward-symbolic', 'Next', 'Next'],
        ]) {
            const btn = new St.Button({
                style_class: 'oneui-media-btn',
                child: new St.Icon({icon_name: icon, icon_size: 15}),
            });
            btn.connect('clicked', () => send(MPRIS_PLAYER_IFACE, method));
            this._attachPressFeedback(btn, PRESS.ICON);
            this._attachTooltip(btn, tip);
            controls.add_child(btn);
            buttons.push(btn);
        }

        const info = new St.Button({style_class: 'oneui-media-open', x_expand: true});
        const infoBox = new St.BoxLayout({style_class: 'oneui-media-info', x_expand: true});
        infoBox.add_child(art);
        infoBox.add_child(meta);
        info.set_child(infoBox);
        info.connect('clicked', () => {
            if (!activePlayer)
                return;
            send(MPRIS_ROOT_IFACE, 'Raise');
            this.close(true);
        });
        this._attachPressFeedback(info, PRESS.CARD);
        top.add_child(info);
        top.add_child(controls);
        card.add_child(top);

        const seek = this._buildSeekRow();
        card.add_child(seek.row);

        // Nothing playing: the card is collapsed instead of showing a dead placeholder.
        let wanted = null;
        let shown = null;
        const update = () => {
            const media = this._getActiveMedia?.() ?? null;
            const has = Boolean(media?.title);
            if (has !== wanted) {
                const first = wanted === null;
                wanted = has;
                if (first)
                    card.visible = has;
                else
                    this._revealActor(card, has);
            }
            seek.update(media);

            const key = JSON.stringify(
                [media?.name, media?.title, media?.artist, media?.status, media?.artUrl]);
            if (key === shown)
                return;
            shown = key;

            activePlayer = media?.name ?? null;
            this._setText(title, media?.title || 'No media playing');
            this._setText(artist, media?.artist || 'Media output');
            this._setIcon(buttons[1].child, media?.status === 'Playing'
                ? 'media-playback-pause-symbolic'
                : 'media-playback-start-symbolic');
            for (const btn of buttons) {
                btn.reactive = Boolean(activePlayer);
                this._fadeTo(btn, activePlayer ? 255 : 110);
            }
            this._applyArt(art, media?.artUrl ?? '');
        };
        update();

        const unwatch = this._watchMedia(update);
        card.connect('destroy', unwatch);
        return card;
    }

    // Position bar for the media card. MPRIS does not announce position changes, so while
    // a track is playing the bar advances on a 1 s display tick and is re-synced from the
    // player every few seconds. The timer only runs while the bar is visible and playing.
    _buildSeekRow() {
        const SYNC_EVERY_TICKS = 5;
        const row = new St.BoxLayout({style_class: 'oneui-seek-row', x_expand: true, visible: false});
        const elapsed = new St.Label({
            style_class: 'oneui-seek-time', text: '0:00', y_align: Clutter.ActorAlign.CENTER,
        });
        const total = new St.Label({
            style_class: 'oneui-seek-time', text: '0:00', y_align: Clutter.ActorAlign.CENTER,
        });
        const hit = new St.BoxLayout({style_class: 'oneui-seek-hit', reactive: true, x_expand: true});
        const bar = new St.BoxLayout({
            style_class: 'oneui-seek-bar', x_expand: true, y_align: Clutter.ActorAlign.CENTER,
        });
        const fill = new St.Widget({style_class: 'oneui-seek-fill', y_expand: true});
        bar.add_child(fill);
        hit.add_child(bar);
        row.add_child(elapsed);
        row.add_child(hit);
        row.add_child(total);

        let state = {name: null, title: '', trackId: '', length: 0, canSeek: false, playing: false};
        let posUs = 0;
        let posAt = 0;
        let dragging = false;
        let dragFraction = 0;
        let grab = null;
        let tickId = 0;
        let ticks = 0;
        let pinned = false;
        let rowWanted = false;
        let alive = true;
        const cancellable = new Gio.Cancellable();
        const nowUs = () => GLib.get_monotonic_time();
        const clamp = v => Math.min(Math.max(v, 0), 1);

        const current = () => {
            const drift = state.playing ? nowUs() - posAt : 0;
            return Math.min(Math.max(posUs + drift, 0), state.length);
        };

        const paint = () => {
            if (!alive)
                return;
            const us = dragging ? dragFraction * state.length : current();
            if (!pinned && hit.width > 0) {
                pinned = true;
                hit.set_width(hit.width);
            }
            if (pinned)
                fill.width = Math.round(hit.width * clamp(state.length > 0 ? us / state.length : 0));
            elapsed.text = formatPosition(us);
            total.text = formatPosition(state.length);
        };
        hit.connect('notify::width', paint);

        const fetchPosition = () => {
            const name = state.name;
            if (!name)
                return;
            Gio.DBus.session.call(
                name, MPRIS_PATH, 'org.freedesktop.DBus.Properties', 'Get',
                new GLib.Variant('(ss)', [MPRIS_PLAYER_IFACE, 'Position']),
                GLib.VariantType.new('(v)'), Gio.DBusCallFlags.NONE, 1500, cancellable,
                (conn, res) => {
                    try {
                        const [value] = conn.call_finish(res).recursiveUnpack();
                        if (!alive || state.name !== name || dragging)
                            return;
                        posUs = Number(value) || 0;
                        posAt = nowUs();
                        state.reportPosition?.(posUs);
                        paint();
                    } catch (e) {
                        // Player gone, or it does not report a position.
                    }
                });
        };

        const stopTick = () => {
            if (tickId) {
                GLib.source_remove(tickId);
                tickId = 0;
            }
        };
        const startTick = () => {
            if (tickId)
                return;
            ticks = 0;
            tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                ticks++;
                paint();
                if (ticks % SYNC_EVERY_TICKS === 0)
                    fetchPosition();
                return GLib.SOURCE_CONTINUE;
            });
        };

        const seekTo = us => {
            const name = state.name;
            if (!name)
                return;
            const target = Math.round(Math.min(Math.max(us, 0), state.length));
            const usable = OBJECT_PATH.test(state.trackId) && !state.trackId.endsWith('/NoTrack');
            const call = (method, params) => Gio.DBus.session.call(
                name, MPRIS_PATH, MPRIS_PLAYER_IFACE, method, params, null,
                Gio.DBusCallFlags.NONE, -1, null, null);
            if (usable)
                call('SetPosition', new GLib.Variant('(ox)', [state.trackId, target]));
            else
                call('Seek', new GLib.Variant('(x)', [target - Math.round(current())]));
            posUs = target;
            posAt = nowUs();
            state.reportPosition?.(target);
        };

        const fromEvent = event => {
            const [sx, sy] = event.get_coords();
            const [ok, lx] = hit.transform_stage_point(sx, sy);
            if (ok && hit.width > 0) {
                dragFraction = clamp(lx / hit.width);
                paint();
            }
        };
        const endDrag = commit => {
            if (!dragging)
                return;
            dragging = false;
            grab?.dismiss();
            grab = null;
            if (commit)
                seekTo(dragFraction * state.length);
            paint();
        };
        hit.connect('button-press-event', (_a, event) => {
            if (!state.canSeek || event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            dragging = true;
            try {
                grab = global.stage.grab(hit);
            } catch (e) {
                grab = null;
            }
            fromEvent(event);
            return Clutter.EVENT_STOP;
        });
        hit.connect('motion-event', (_a, event) => {
            if (!dragging)
                return Clutter.EVENT_PROPAGATE;
            fromEvent(event);
            return Clutter.EVENT_STOP;
        });
        hit.connect('button-release-event', () => {
            endDrag(true);
            return Clutter.EVENT_STOP;
        });

        row.connect('destroy', () => {
            alive = false;
            cancellable.cancel();
            stopTick();
            grab?.dismiss();
            grab = null;
        });

        const update = media => {
            const next = {
                name: media?.name ?? null,
                title: media?.title ?? '',
                trackId: media?.trackId ?? '',
                length: Number(media?.length) || 0,
                canSeek: Boolean(media?.canSeek),
                playing: media?.status === 'Playing',
                reportPosition: media?.reportPosition ?? null,
            };
            const show = Boolean(media) && next.length > 0;
            const trackChanged = next.name !== state.name || next.trackId !== state.trackId ||
                next.title !== state.title;
            const playChanged = next.playing !== state.playing;

            if (playChanged && state.playing) {
                // Freeze the clock where it stopped before the state flips.
                posUs = current();
                posAt = nowUs();
            }
            state = next;
            hit.reactive = state.canSeek;
            if (trackChanged) {
                posUs = 0;
                posAt = nowUs();
            }
            if (playChanged)
                posAt = nowUs();

            if (show !== rowWanted) {
                const first = !row.get_parent()?.mapped;
                rowWanted = show;
                if (first)
                    row.visible = show;
                else
                    this._revealActor(row, show);
            }

            if (show && (trackChanged || playChanged))
                fetchPosition();
            if (show && state.playing)
                startTick();
            else
                stopTick();
            paint();
        };

        return {row, update};
    }

    _applyArt(bin, url) {
        if (bin._artUrl === undefined)
            bin.connect('destroy', () => (bin._artUrl = null));
        bin._artUrl = url;
        bin.style = null;
        bin.get_child()?.destroy();
        bin.set_child(new St.Icon({icon_name: 'audio-x-generic-symbolic', icon_size: 18}));

        const show = file => {
            if (bin._artUrl !== url || !file.query_exists(null))
                return;
            bin.get_child()?.destroy();
            bin.style = `background-image: url("${file.get_uri()}"); background-size: cover;`;
            if (bin.mapped && this._animationsOn()) {
                bin.remove_transition('opacity');
                bin.opacity = 0;
                bin.ease({opacity: 255, duration: 240, mode: EASE_OUT_QUAD});
            }
        };

        if (url.startsWith('/')) {
            show(Gio.File.new_for_path(url));
            return;
        }
        if (url.startsWith('file://')) {
            show(Gio.File.new_for_uri(url));
            return;
        }
        if (!/^https?:\/\//.test(url))
            return;

        const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'notification-island']);
        const cached = Gio.File.new_for_path(GLib.build_filenamev(
            [dir, `art-${GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, url, -1)}`]));
        if (cached.query_exists(null)) {
            show(cached);
            return;
        }
        Gio.File.new_for_uri(url).load_contents_async(this._artCancellable, (file, res) => {
            try {
                const [, bytes] = file.load_contents_finish(res);
                GLib.mkdir_with_parents(dir, 0o700);
                cached.replace_contents_async(
                    bytes, null, false, Gio.FileCreateFlags.NONE, this._artCancellable,
                    (c, writeRes) => {
                        try {
                            c.replace_contents_finish(writeRes);
                            show(c);
                        } catch (e) {
                            // Keep the generic media icon.
                        }
                    });
            } catch (e) {
                // Keep the generic media icon.
            }
        });
    }

    _buildPillTile(iconName, title, subtitle, initialActive, onToggle, opts = {}) {
        let active = initialActive;
        const split = Boolean(opts.open);
        const btn = new St.Button({
            style_class: active ? 'oneui-pill-tile oneui-pill-tile-active' : 'oneui-pill-tile',
            x_expand: true,
            button_mask: opts.secondary
                ? St.ButtonMask.ONE | St.ButtonMask.THREE
                : St.ButtonMask.ONE,
        });
        const box = new St.BoxLayout({style_class: 'oneui-pill-tile-inner', x_expand: true});
        const icon = new St.Icon({icon_name: iconName, icon_size: 18});
        const circle = split
            ? new St.Button({child: icon, y_align: Clutter.ActorAlign.CENTER, button_mask: St.ButtonMask.ONE})
            : new St.Bin({child: icon, y_align: Clutter.ActorAlign.CENTER});
        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        const titleLabel = new St.Label({style_class: 'oneui-tile-title', text: title});
        const subLabel = new St.Label({style_class: 'oneui-tile-sub', text: subtitle});
        subLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        text.add_child(titleLabel);
        text.add_child(subLabel);
        box.add_child(circle);
        box.add_child(text);
        btn.set_child(box);

        const paint = () => {
            this._restyle(btn, () => {
                btn.style_class = active ? 'oneui-pill-tile oneui-pill-tile-active' : 'oneui-pill-tile';
            });
            this._restyle(circle, () => {
                circle.style_class = (active
                    ? 'oneui-circle-badge oneui-circle-badge-active'
                    : 'oneui-circle-badge') + (split ? ' oneui-circle-btn' : '');
            });
            if (opts.iconFor)
                this._setIcon(icon, opts.iconFor(active));
        };
        paint();
        this._attachPressFeedback(btn, PRESS.TILE);

        const toggle = () => {
            active = !active;
            paint();
            this._pulseActor(circle);
            this._setText(subLabel, opts.subtitleFor ? opts.subtitleFor(active) : (active ? 'On' : 'Off'));
            onToggle?.(active);
        };
        if (split)
            circle.connect('clicked', () => toggle());
        btn.connect('clicked', (_b, which) => {
            if (which === Clutter.BUTTON_SECONDARY) {
                opts.secondary?.();
                return;
            }
            if (split)
                opts.open();
            else
                toggle();
        });
        return btn;
    }

    _buildQuickToggle(spec) {
        let active = spec.get ? spec.get() : false;
        const btn = new St.Button({
            x_expand: true,
            button_mask: spec.secondary
                ? St.ButtonMask.ONE | St.ButtonMask.THREE
                : St.ButtonMask.ONE,
        });
        const split = Boolean(spec.open);
        const icon = new St.Icon({icon_name: spec.icon, icon_size: 16});
        const circle = split
            ? new St.Button({child: icon, y_align: Clutter.ActorAlign.CENTER, button_mask: St.ButtonMask.ONE})
            : new St.Bin({child: icon, y_align: Clutter.ActorAlign.CENTER});
        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        text.add_child(new St.Label({style_class: 'oneui-quick-toggle-label', text: spec.label}));
        let subtitle = null;
        if (spec.subtitle !== undefined) {
            subtitle = new St.Label({style_class: 'oneui-tile-sub', text: spec.subtitle});
            subtitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            text.add_child(subtitle);
        }
        const content = new St.BoxLayout({style_class: 'oneui-quick-toggle-content', x_expand: true});
        content.add_child(circle);
        content.add_child(text);
        btn.set_child(content);

        const paint = () => {
            this._restyle(btn, () => {
                btn.style_class = active
                    ? 'oneui-quick-toggle oneui-quick-toggle-active'
                    : 'oneui-quick-toggle';
            });
            this._restyle(circle, () => {
                circle.style_class = (active ? 'oneui-circle-badge oneui-circle-badge-active' : 'oneui-circle-badge') +
                    (split ? ' oneui-circle-btn' : '');
            });
        };
        paint();
        this._attachPressFeedback(btn, PRESS.TILE);

        let alive = true;
        btn.connect('destroy', () => (alive = false));
        spec.onBuilt?.(state => {
            if (!alive)
                return;
            if (subtitle && state.subtitle !== undefined)
                this._setText(subtitle, state.subtitle);
            if (state.active !== undefined)
                active = state.active;
            paint();
        });

        const activate = () => {
            if (spec.action) {
                this._pulseActor(circle);
                spec.action();
                return;
            }
            active = !active;
            spec.set(active);
            paint();
            this._pulseActor(circle);
            if (subtitle && spec.subtitleFor)
                this._setText(subtitle, spec.subtitleFor(active));
        };
        if (split)
            circle.connect('clicked', () => activate());
        btn.connect('clicked', (_b, which) => {
            if (which === Clutter.BUTTON_SECONDARY) {
                spec.secondary?.();
                return;
            }
            if (split)
                spec.open();
            else
                activate();
        });
        return btn;
    }

    _animationsOn() {
        try {
            return St.Settings.get().enable_animations !== false;
        } catch (e) {
            return true;
        }
    }

    _staggerChildren(panel) {
        const source = panel?._staggerTargets ?? panel?.get_children?.() ?? [];
        // Stagger the toggle rows individually instead of the group as one block.
        const list = [];
        for (const child of source) {
            if (child?.has_style_class_name?.('oneui-toggles-group'))
                list.push(...child.get_children());
            else
                list.push(child);
        }

        const animate = this._animationsOn();
        let delay = 0;
        for (const child of list) {
            if (!child?.visible)
                continue;
            child.remove_all_transitions();
            if (!animate) {
                child.set({opacity: 255, translation_y: 0});
                continue;
            }
            child.set({opacity: 0, translation_y: -10});
            child.ease({
                opacity: 255,
                translation_y: 0,
                duration: 280,
                delay,
                mode: EASE_OUT_QUART,
            });
            delay = Math.min(delay + 24, 192);
        }
    }

    // Quick squash, then a springy release.
    _pulseActor(actor) {
        if (!actor)
            return;
        actor.remove_all_transitions();
        if (!actor.mapped || !this._animationsOn()) {
            actor.set({scale_x: 1, scale_y: 1});
            return;
        }
        actor.set_pivot_point(0.5, 0.5);
        actor.ease({
            scale_x: 0.86,
            scale_y: 0.86,
            duration: 70,
            mode: EASE_OUT_QUAD,
            onComplete: () => {
                actor.ease({
                    scale_x: 1,
                    scale_y: 1,
                    duration: 320,
                    mode: EASE_OUT_BACK,
                });
            },
        });
    }

    // Shrinks a button while it is held down and springs it back on release.
    _attachPressFeedback(btn, depth = PRESS.TILE) {
        btn.set_pivot_point(0.5, 0.5);
        btn.connect('notify::pressed', () => {
            if (!this._animationsOn() || !btn.mapped) {
                btn.remove_all_transitions();
                btn.set({scale_x: 1, scale_y: 1});
                return;
            }
            if (btn.pressed) {
                btn.ease({scale_x: depth, scale_y: depth, duration: 90, mode: EASE_OUT_QUAD});
            } else {
                btn.ease({scale_x: 1, scale_y: 1, duration: 320, mode: EASE_OUT_BACK});
            }
        });
        return btn;
    }

    // Fades an actor out, swaps its content, then fades it back in.
    _crossfade(actor, value, read, write) {
        if (!actor || actor._fadeValue === value)
            return;
        if (actor._fadeValue === undefined && read() === value)
            return;

        actor.remove_transition('opacity');
        if (!actor.mapped || !this._animationsOn()) {
            actor._fadeValue = undefined;
            write(value);
            actor.opacity = 255;
            return;
        }

        actor._fadeValue = value;
        actor.ease({
            opacity: 0,
            duration: 70,
            mode: EASE_IN_QUAD,
            onComplete: () => {
                const next = actor._fadeValue;
                actor._fadeValue = undefined;
                if (next !== undefined)
                    write(next);
                actor.ease({opacity: 255, duration: 170, mode: EASE_OUT_QUAD});
            },
        });
    }

    _setText(label, text) {
        this._crossfade(label, text, () => label.text, v => (label.text = v));
    }

    _setIcon(icon, name) {
        this._crossfade(icon, name, () => icon.icon_name, v => (icon.icon_name = v));
    }

    _fadeTo(actor, opacity) {
        if (actor.opacity === opacity && !actor.get_transition('opacity'))
            return;
        if (!actor.mapped || !this._animationsOn()) {
            actor.remove_transition('opacity');
            actor.opacity = opacity;
            return;
        }
        actor.ease({opacity, duration: 180, mode: EASE_OUT_QUAD});
    }

    // Expands or collapses a block of the panel by animating its height.
    _revealActor(actor, show) {
        const wasVisible = actor.visible;
        const fromHeight = wasVisible ? actor.get_height() : 0;
        const fromOpacity = wasVisible ? actor.opacity : 0;
        const fromShift = wasVisible ? actor.translation_y : -6;
        actor.remove_all_transitions();
        actor.clip_to_allocation = true;

        if (!this._animationsOn()) {
            actor.set({visible: show, height: -1, opacity: 255, translation_y: 0});
            return;
        }

        if (show) {
            actor.set({visible: true, height: -1});
            const [, natural] = actor.get_preferred_height(-1);
            actor.set({height: fromHeight, opacity: fromOpacity, translation_y: fromShift});
            actor.ease({
                height: natural,
                opacity: 255,
                translation_y: 0,
                duration: 240,
                mode: EASE_OUT_QUART,
                onComplete: () => actor.set_height(-1),
            });
            return;
        }

        if (!wasVisible)
            return;
        actor.set({height: fromHeight});
        actor.ease({
            height: 0,
            opacity: 0,
            translation_y: -6,
            duration: 170,
            mode: EASE_IN_QUAD,
            onComplete: () => {
                actor.set({visible: false, height: -1, opacity: 255, translation_y: 0});
            },
        });
    }

    _readPaint(actor) {
        try {
            const node = actor.get_theme_node();
            if (node.get_background_gradient()[0] !== St.GradientType.NONE)
                return null;
            const bg = node.get_background_color();
            const fg = node.get_foreground_color();
            return {
                bg: [bg.red, bg.green, bg.blue, bg.alpha],
                fg: [fg.red, fg.green, fg.blue, fg.alpha],
            };
        } catch (e) {
            return null;
        }
    }

    _stopRestyle(actor) {
        const tween = actor._styleTween;
        if (!tween)
            return;
        actor._styleTween = null;
        tween.adjustment.remove_transition('value');
        actor.style = null;
    }

    // Runs apply() (which swaps style classes) and fades background and text
    // colour from the old look to the new one instead of snapping.
    _restyle(actor, apply) {
        const animate = actor.mapped && this._animationsOn();
        const from = animate ? this._readPaint(actor) : null;
        this._stopRestyle(actor);
        apply();
        if (!from)
            return;

        const to = this._readPaint(actor);
        const same = (a, b) => a.every((v, i) => v === b[i]);
        if (!to || (same(from.bg, to.bg) && same(from.fg, to.fg)))
            return;

        if (!actor._styleHooked) {
            actor._styleHooked = true;
            actor.connect('destroy', () => this._stopRestyle(actor));
        }

        const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
        const rgba = c => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${(c[3] / 255).toFixed(3)})`;
        const paintAt = t => {
            actor.style = `background-color: ${rgba(mix(from.bg, to.bg, t))}; ` +
                `color: ${rgba(mix(from.fg, to.fg, t))};`;
        };

        const adjustment = new St.Adjustment({lower: 0, upper: 1, page_size: 0, value: 0});
        adjustment.connect('notify::value', () => {
            if (actor._styleTween?.adjustment === adjustment)
                paintAt(adjustment.value);
        });
        actor._styleTween = {adjustment};
        paintAt(0);
        adjustment.ease(1, {
            duration: 200,
            mode: EASE_OUT_CUBIC,
            onComplete: () => {
                if (actor._styleTween?.adjustment !== adjustment)
                    return;
                actor._styleTween = null;
                actor.style = null;
            },
        });
    }

    _buildBrightnessRow() {
        const row = new St.BoxLayout({style_class: 'oneui-slider-row'});
        const ddc = this._ddc;
        const initial = Math.min(Math.max(ddc.value / ddc.max, 0), 1);
        row.add_child(this._buildSliderTrack(
            'display-brightness-symbolic', 'Brightness', initial,
            fraction => this._setDdcBrightness(fraction)));
        const infoBtn = new St.Button({
            style_class: 'oneui-side-circle-btn',
            child: new St.Icon({icon_name: 'preferences-desktop-display-symbolic', icon_size: 16}),
        });
        infoBtn.connect('clicked', () => this._openSettings('display'));
        this._attachPressFeedback(infoBtn, PRESS.ICON);
        this._attachTooltip(infoBtn, 'Display settings');
        row.add_child(infoBtn);
        return row;
    }

    _buildVolumeRow() {
        const row = new St.BoxLayout({style_class: 'oneui-slider-row'});
        const mixer = Volume.getMixerControl();
        const maxVol = mixer?.get_vol_max_norm() || 65536;
        let sink = null;

        const slider = this._buildSliderTrack('audio-volume-high-symbolic', 'Volume', 0.65, fraction => {
            const s = Volume.getMixerControl()?.get_default_sink();
            if (s) {
                if (s.is_muted)
                    s.change_is_muted(false);
                s.volume = Math.round(fraction * maxVol);
                s.push_volume();
            }
        });
        row.add_child(slider);

        const muteBtn = new St.Button({
            child: new St.Icon({icon_size: 16}),
            button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
        });
        const paintMute = muted => {
            muteBtn.style_class = muted ? 'oneui-side-circle-btn' : 'oneui-side-circle-btn oneui-side-circle-active';
            muteBtn.child.icon_name = muted ? 'audio-volume-muted-symbolic' : 'audio-volume-high-symbolic';
        };
        paintMute(false);
        this._attachPressFeedback(muteBtn, PRESS.ICON);
        this._attachTooltip(muteBtn, 'Mute (right-click: sound settings)');
        muteBtn.connect('clicked', (_b, which) => {
            if (which === Clutter.BUTTON_SECONDARY) {
                this._openSettings('sound');
                return;
            }
            const s = Volume.getMixerControl()?.get_default_sink();
            if (!s)
                return;
            const muted = !s.is_muted;
            s.change_is_muted(muted);
            paintMute(muted);
        });
        row.add_child(muteBtn);

        const outputBtn = new St.Button({
            style_class: 'oneui-side-circle-btn',
            child: new St.Icon({icon_name: 'audio-headphones-symbolic', icon_size: 16}),
        });
        outputBtn.connect('clicked', () => this._showMini('sound'));
        this._attachPressFeedback(outputBtn, PRESS.ICON);
        this._attachTooltip(outputBtn, 'Sound output');
        row.add_child(outputBtn);

        const sync = () => {
            if (!sink)
                return;
            slider.setFraction(sink.volume / maxVol);
            paintMute(sink.is_muted);
        };
        const bindSink = () => {
            sink?.disconnectObject(row);
            sink = mixer.get_default_sink();
            sink?.connectObject('notify::volume', sync, 'notify::is-muted', sync, row);
            sync();
        };
        mixer?.connectObject('default-sink-changed', bindSink, row);
        if (mixer)
            bindSink();
        return row;
    }

    _buildSliderTrack(iconName, label, initialFraction, onCommit, opts = {}) {
        const {osd = true, readout = f => `${Math.round(f * 100)}%`, keyStep = 0.02} = opts;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const KNOB = Math.round(36 * scale);
        const PAD = Math.round(6 * scale);
        const SCROLL_STEP = 0.04;
        const COMMIT_MS = 40;
        const SETTLE_MS = 350;
        const READOUT_MS = 900;
        const PAGE_STEP = 0.1;

        const track = new St.BoxLayout({
            style_class: 'oneui-slider-track',
            reactive: true,
            can_focus: true,
            x_expand: true,
        });
        const fill = new St.BoxLayout({
            style_class: 'oneui-slider-fill',
            y_align: Clutter.ActorAlign.CENTER,
        });
        fill.add_child(new St.Icon({
            icon_name: iconName,
            icon_size: 16,
            style_class: 'oneui-slider-icon',
        }));
        track.add_child(fill);

        const clamp = f => Math.min(Math.max(f, 0), 1);
        const nowMs = () => GLib.get_monotonic_time() / 1000;
        let fraction = clamp(initialFraction);
        let dragging = false;
        let grab = null;
        let lastTouch = 0;
        let widthPinned = false;
        let commitTimer = 0;
        let commitPending = null;
        let settleTimer = 0;
        let outside = null;
        let lastScrollTime = -1;
        let lastScrollKind = '';
        let readoutTimer = 0;
        const readoutKey = `slider:${++this._floatSeq}`;

        const travel = () => track.width - PAD - KNOB;
        const syncFillWidth = animate => {
            if (!widthPinned && track.width > 0) {
                widthPinned = true;
                track.set_width(track.width);
            }
            if (travel() <= 0)
                return;
            const width = Math.round(KNOB + travel() * fraction);
            fill.remove_all_transitions();
            if (animate)
                fill.ease({width, duration: 90, mode: EASE_OUT_QUAD});
            else
                fill.width = width;
        };

        // A small bubble above the knob shows the value while it is being changed.
        const touchReadout = () => {
            if (!track.mapped)
                return;
            const [tx, ty] = track.get_transformed_position();
            const knobX = tx + PAD / 2 + KNOB / 2 + Math.max(travel(), 0) * fraction;
            this._floatShow(readoutKey, readout(fraction), knobX, ty);
            if (readoutTimer)
                GLib.source_remove(readoutTimer);
            readoutTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, READOUT_MS, () => {
                if (dragging)
                    return GLib.SOURCE_CONTINUE;
                readoutTimer = 0;
                this._floatHide(readoutKey);
                return GLib.SOURCE_REMOVE;
            });
        };

        const send = f => {
            onCommit?.(f);
            if (osd)
                this._onOsd?.(iconName, label, f);
        };
        const queueCommit = f => {
            if (commitTimer) {
                commitPending = f;
                return;
            }
            send(f);
            commitTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, COMMIT_MS, () => {
                if (commitPending === null) {
                    commitTimer = 0;
                    return GLib.SOURCE_REMOVE;
                }
                const next = commitPending;
                commitPending = null;
                send(next);
                return GLib.SOURCE_CONTINUE;
            });
        };
        const flushCommit = () => {
            if (commitPending === null)
                return;
            const f = commitPending;
            commitPending = null;
            send(f);
        };

        const userSet = (f, animate) => {
            fraction = clamp(f);
            lastTouch = nowMs();
            syncFillWidth(animate);
            queueCommit(fraction);
            touchReadout();
        };

        const settle = () => {
            if (settleTimer || outside === null)
                return;
            settleTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS, () => {
                if (dragging || nowMs() - lastTouch < SETTLE_MS)
                    return GLib.SOURCE_CONTINUE;
                settleTimer = 0;
                if (outside !== null) {
                    fraction = clamp(outside);
                    outside = null;
                    syncFillWidth(this._animationsOn());
                }
                return GLib.SOURCE_REMOVE;
            });
        };
        track.setFraction = f => {
            if (dragging || nowMs() - lastTouch < SETTLE_MS) {
                outside = f;
                settle();
                return;
            }
            outside = null;
            fraction = clamp(f);
            syncFillWidth(this._animationsOn());
        };

        const applyPointer = (event, animate = false) => {
            const [sx, sy] = event.get_coords();
            const [ok, lx] = track.transform_stage_point(sx, sy);
            if (ok && travel() > 0)
                userSet((lx - PAD / 2 - KNOB / 2) / travel(), animate);
        };
        const endDrag = () => {
            if (!dragging)
                return;
            dragging = false;
            grab?.dismiss();
            grab = null;
            flushCommit();
            settle();
        };

        track.connect('notify::width', () => syncFillWidth(false));
        track.connect('destroy', () => {
            dragging = false;
            grab?.dismiss();
            grab = null;
            if (commitPending !== null)
                onCommit?.(commitPending);
            commitPending = null;
            if (commitTimer)
                GLib.source_remove(commitTimer);
            if (settleTimer)
                GLib.source_remove(settleTimer);
            commitTimer = 0;
            settleTimer = 0;
            if (readoutTimer)
                GLib.source_remove(readoutTimer);
            readoutTimer = 0;
            this._floatHide(readoutKey, true);
        });

        track.connect('button-press-event', (_a, event) => {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            dragging = true;
            try {
                grab = global.stage.grab(track);
            } catch (e) {
                grab = null;
            }
            applyPointer(event, true);
            return Clutter.EVENT_STOP;
        });
        track.connect('motion-event', (_a, event) => {
            if (!dragging)
                return Clutter.EVENT_PROPAGATE;
            applyPointer(event);
            return Clutter.EVENT_STOP;
        });
        track.connect('button-release-event', () => {
            endDrag();
            return Clutter.EVENT_STOP;
        });
        track.connect('leave-event', () => {
            if (!grab)
                endDrag();
            return Clutter.EVENT_PROPAGATE;
        });

        track.connect('key-press-event', (_a, event) => {
            let next;
            switch (event.get_key_symbol()) {
            case Clutter.KEY_Left:
            case Clutter.KEY_Down:
                next = fraction - keyStep;
                break;
            case Clutter.KEY_Right:
            case Clutter.KEY_Up:
                next = fraction + keyStep;
                break;
            case Clutter.KEY_Page_Down:
                next = fraction - PAGE_STEP;
                break;
            case Clutter.KEY_Page_Up:
                next = fraction + PAGE_STEP;
                break;
            case Clutter.KEY_Home:
                next = 0;
                break;
            case Clutter.KEY_End:
                next = 1;
                break;
            default:
                return Clutter.EVENT_PROPAGATE;
            }
            userSet(next, true);
            return Clutter.EVENT_STOP;
        });

        track.connect('scroll-event', (_a, event) => {
            if (event.is_pointer_emulated?.())
                return Clutter.EVENT_STOP;
            const direction = event.get_scroll_direction();
            const smooth = direction === Clutter.ScrollDirection.SMOOTH;
            const time = event.get_time();
            const kind = smooth ? 's' : 'd';
            if (time === lastScrollTime && kind !== lastScrollKind)
                return Clutter.EVENT_STOP;
            lastScrollTime = time;
            lastScrollKind = kind;

            let step = 0;
            if (direction === Clutter.ScrollDirection.UP) {
                step = SCROLL_STEP;
            } else if (direction === Clutter.ScrollDirection.DOWN) {
                step = -SCROLL_STEP;
            } else if (smooth) {
                const [, dy] = event.get_scroll_delta();
                step = -Math.min(Math.max(dy, -1), 1) * SCROLL_STEP;
            }
            if (!step)
                return Clutter.EVENT_PROPAGATE;
            userSet(fraction + step, Math.abs(step) >= SCROLL_STEP * 0.75);
            return Clutter.EVENT_STOP;
        });
        return track;
    }

    _buildActionPill(iconName, title, subtitle, onClick) {
        const btn = new St.Button({style_class: 'oneui-pill-tile', x_expand: true});
        const box = new St.BoxLayout({style_class: 'oneui-pill-tile-inner', x_expand: true});
        box.add_child(new St.Bin({
            style_class: 'oneui-circle-badge',
            child: new St.Icon({icon_name: iconName, icon_size: 16}),
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const col = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        col.add_child(new St.Label({style_class: 'oneui-tile-title', text: title}));
        const subLabel = new St.Label({style_class: 'oneui-tile-sub', text: subtitle});
        subLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        col.add_child(subLabel);
        box.add_child(col);
        btn.set_child(box);
        btn.connect('clicked', onClick);
        this._attachPressFeedback(btn, PRESS.TILE);
        return btn;
    }

    // ---- Persisted quick preferences ---------------------------------------------
}
