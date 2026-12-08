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
import {EASE_OUT_EXPO, EASE_OUT_CUBIC, EASE_IN_QUAD, EASE_OUT_QUAD, MONTH_NAMES, PORTRAIT_TRANSFORM, PROTON_INTERFACE, ORIENTATIONS, DNS_AUTO_ICON, DNS_PROVIDER_ICON, DNS_PROVIDERS, sameSet, pickV4, formatNotifTime, hslaToRgba, classifyDns, formatRefresh, describeDisplays, buildMonitorsRequest} from './panels-shared.js';

export class MiniViewsMixin {
    _prefsPath() {
        return GLib.build_filenamev([GLib.get_user_config_dir(), 'dynamic-island-oneui.json']);
    }

    _loadPrefs() {
        try {
            const [ok, bytes] = GLib.file_get_contents(this._prefsPath());
            this._prefs = ok ? JSON.parse(new TextDecoder().decode(bytes)) : {};
        } catch (e) {
            this._prefs = {};
        }
    }

    _savePrefs() {
        try {
            GLib.file_set_contents(this._prefsPath(), JSON.stringify(this._prefs));
        } catch (e) {
            log(`One UI could not save its settings: ${e.message}`);
        }
    }

    // ---- NetworkManager ----------------------------------------------------------

    _nmDevices(type) {
        return this._nm?.get_devices().filter(d => d.get_device_type() === type) ?? [];
    }

    _ethernetState() {
        const dev = this._nmDevices(NM.DeviceType.ETHERNET)[0];
        if (!dev)
            return null;
        const state = dev.get_state();
        const connected = state === NM.DeviceState.ACTIVATED;
        const connecting = state >= NM.DeviceState.PREPARE && state < NM.DeviceState.ACTIVATED;
        let text = 'Disconnected';
        if (connected)
            text = 'Connected';
        else if (connecting)
            text = 'Connecting…';
        else if (state <= NM.DeviceState.UNAVAILABLE)
            text = 'Cable unplugged';
        return {dev, active: connected || connecting, text};
    }

    _setEthernet(on) {
        const toggle = this._findQuickToggle(Main.panel.statusArea.quickSettings, ['wired', 'ethernet']);
        if (toggle) {
            this._clickQuickToggle(toggle, on);
            return;
        }
        const state = this._ethernetState();
        if (!state || !this._nm)
            return;
        if (on) {
            this._nm.activate_connection_async(null, state.dev, null, null, (client, res) => {
                try {
                    client.activate_connection_finish(res);
                } catch (e) {
                    log(`One UI could not connect Ethernet: ${e.message}`);
                }
            });
        } else {
            state.dev.disconnect_async(null, (dev, res) => {
                try {
                    dev.disconnect_finish(res);
                } catch (e) {
                    log(`One UI could not disconnect Ethernet: ${e.message}`);
                }
            });
        }
    }

    _setWifi(on) {
        const toggle = this._findQuickToggle(
            Main.panel.statusArea.quickSettings, ['wi-fi', 'wifi', 'wireless']);
        if (toggle)
            this._clickQuickToggle(toggle, on);
        else if (this._nm)
            this._nm.wireless_enabled = on;
        else
            this._runCommand(['nmcli', 'radio', 'wifi', on ? 'on' : 'off']);
    }

    // ---- DNS ---------------------------------------------------------------------

    _dnsState() {
        const active = this._nm?.get_primary_connection();
        const setting = active?.get_connection()?.get_setting_ip4_config();
        if (!active || !setting)
            return null;
        const manual = [];
        for (let i = 0; i < setting.get_num_dns(); i++)
            manual.push(setting.get_dns(i));
        const effective = [...(active.get_ip4_config()?.get_nameservers() ?? [])];
        const state = classifyDns(manual, effective);
        if (state.mode === 'auto')
            this._dnsAutoAddr = pickV4(state.servers);
        return state;
    }

    _preferredDnsProvider() {
        return DNS_PROVIDERS.find(p => p.id === this._prefs.dnsProvider) ?? DNS_PROVIDERS[0];
    }

    _setDns(provider, callback) {
        const nm = this._nm;
        const active = nm?.get_primary_connection();
        const conn = active?.get_connection();
        const device = active?.get_devices()[0];
        const ip4 = conn?.get_setting_ip4_config();
        if (!conn || !ip4) {
            callback(false);
            return;
        }
        const fill = (setting, addresses) => {
            setting.clear_dns();
            for (const address of addresses)
                setting.add_dns(address);
            setting.ignore_auto_dns = addresses.length > 0;
        };
        fill(ip4, provider?.v4 ?? []);
        const ip6 = conn.get_setting_ip6_config();
        if (ip6 && !['ignore', 'disabled'].includes(ip6.get_method()))
            fill(ip6, provider?.v6 ?? []);

        conn.commit_changes_async(true, null, (c, res) => {
            try {
                c.commit_changes_finish(res);
            } catch (e) {
                log(`One UI could not save the DNS change: ${e.message}`);
                callback(false);
                return;
            }
            if (!device) {
                callback(true);
                return;
            }
            device.reapply_async(c, 0, 0, null, (d, r) => {
                try {
                    d.reapply_finish(r);
                    callback(true);
                } catch (e) {
                    nm.activate_connection_async(c, d, null, null, (client, r2) => {
                        try {
                            client.activate_connection_finish(r2);
                            callback(true);
                        } catch (e2) {
                            log(`One UI could not apply the DNS change: ${e2.message}`);
                            callback(false);
                        }
                    });
                }
            });
        });
    }

    // ---- Mini settings views -----------------------------------------------------

    _showMini(view) {
        this._qsView = view;
        this._pendingTransition = 'forward';
        this.open('quick-settings');
    }

    _leaveMini() {
        this._qsView = null;
        this._pendingTransition = 'back';
        this.open('quick-settings');
    }

    _buildMiniView(view) {
        switch (view) {
        case 'bluetooth': return this._buildBluetoothView();
        case 'wifi': return this._buildWifiView();
        case 'ethernet': return this._buildEthernetView();
        case 'dns': return this._buildDnsView();
        case 'displays': return this._buildDisplaysView();
        case 'orientation': return this._buildOrientationView();
        case 'dnd': return this._buildModeView('dnd');
        case 'awake': return this._buildModeView('awake');
        case 'about': return this._buildAboutView();
        case 'sound': return this._buildSoundView();
        case 'appearance': return this._buildAppearanceView();
        case 'nightlight': return this._buildNightLightView();
        default: return null;
        }
    }

    _buildMiniShell(title, settingsPage) {
        const panel = new St.BoxLayout({
            style_class: 'oneui-panel',
            orientation: Clutter.Orientation.VERTICAL,
        });

        const header = new St.BoxLayout({style_class: 'oneui-mini-header'});
        const back = new St.Button({
            style_class: 'oneui-mini-back',
            child: new St.Icon({icon_name: 'go-previous-symbolic', icon_size: 16}),
            y_align: Clutter.ActorAlign.CENTER,
        });
        back.connect('clicked', () => this._leaveMini());
        header.add_child(back);
        header.add_child(new St.Label({
            style_class: 'oneui-mini-title',
            text: title,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const settings = new St.Button({
            style_class: 'oneui-footer-pill',
            label: 'Settings',
            y_align: Clutter.ActorAlign.CENTER,
        });
        settings.connect('clicked', () => this._openSettings(...settingsPage));
        header.add_child(settings);
        panel.add_child(header);

        const body = new St.BoxLayout({
            style_class: 'oneui-mini-body',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        panel.add_child(body);
        return {panel, body};
    }

    _buildMiniGroup() {
        return new St.BoxLayout({
            style_class: 'oneui-mini-group',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
    }

    _liveList(container, fetch, render, intervalMs = 1500) {
        let signature = null;
        let inflight = false;
        let alive = true;
        const tick = () => {
            if (inflight || !alive)
                return;
            inflight = true;
            fetch(data => {
                inflight = false;
                if (!alive)
                    return;
                const next = JSON.stringify(data);
                if (next === signature)
                    return;
                signature = next;
                container.destroy_all_children();
                render(data);
            });
        };
        // intervalMs = 0 means no polling: the caller refreshes from signals.
        const timerId = intervalMs > 0
            ? GLib.timeout_add(GLib.PRIORITY_DEFAULT, intervalMs, () => {
                tick();
                return GLib.SOURCE_CONTINUE;
            })
            : 0;
        container.connect('destroy', () => {
            alive = false;
            if (timerId)
                GLib.source_remove(timerId);
        });
        tick();
        return tick;
    }

    _buildMiniNote(text) {
        const label = new St.Label({style_class: 'oneui-mini-note', text, x_expand: true});
        label.clutter_text.line_wrap = true;
        label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        return label;
    }

    _buildMiniSection(text) {
        return new St.Label({style_class: 'oneui-mini-section', text: text.toUpperCase()});
    }

    _buildMiniRow({icon = null, gicon = null, fallback = 'dialog-question-symbolic', title, sub = '', selected = false, onClick = null}) {
        const styleClass = selected ? 'oneui-mini-row oneui-mini-row-selected' : 'oneui-mini-row';
        const inner = new St.BoxLayout({style_class: 'oneui-mini-row-inner', x_expand: true});
        if (gicon || icon) {
            const iconProps = {
                fallback_icon_name: fallback,
                icon_size: 18,
                style_class: 'oneui-mini-icon',
                y_align: Clutter.ActorAlign.CENTER,
            };
            if (gicon)
                iconProps.gicon = gicon;
            else
                iconProps.icon_name = icon;
            inner.add_child(new St.Icon(iconProps));
        }
        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const titleLabel = new St.Label({style_class: 'oneui-mini-row-title', text: title});
        titleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        text.add_child(titleLabel);
        if (sub) {
            const subLabel = new St.Label({style_class: 'oneui-mini-row-sub', text: sub});
            subLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            text.add_child(subLabel);
        }
        inner.add_child(text);
        if (selected && onClick) {
            inner.add_child(new St.Icon({
                icon_name: 'object-select-symbolic',
                icon_size: 16,
                style_class: 'oneui-mini-check',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        if (!onClick) {
            const row = new St.BoxLayout({style_class: styleClass, x_expand: true});
            row.add_child(inner);
            return row;
        }
        const row = new St.Button({style_class: styleClass, x_expand: true, child: inner});
        row.connect('clicked', () => onClick());
        return row;
    }

    _buildMiniInfoRow(label, value) {
        const row = new St.BoxLayout({style_class: 'oneui-mini-row', x_expand: true});
        row.add_child(new St.Label({
            style_class: 'oneui-mini-row-sub',
            text: label,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const valueLabel = new St.Label({
            style_class: 'oneui-mini-row-title',
            text: value || '—',
            y_align: Clutter.ActorAlign.CENTER,
        });
        valueLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        row.add_child(valueLabel);
        return row;
    }

    _buildMiniSwitchRow(title, sub, active, onToggle) {
        const row = new St.BoxLayout({style_class: 'oneui-mini-row', x_expand: true});
        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        text.add_child(new St.Label({style_class: 'oneui-mini-row-title', text: title}));
        const subLabel = new St.Label({style_class: 'oneui-mini-row-sub', text: sub});
        subLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        text.add_child(subLabel);
        row.add_child(text);

        let on = active;
        const sw = new St.Button({y_align: Clutter.ActorAlign.CENTER, label: on ? 'On' : 'Off'});
        const paint = () => {
            sw.style_class = on ? 'oneui-mini-switch oneui-mini-switch-on' : 'oneui-mini-switch';
            sw.label = on ? 'On' : 'Off';
        };
        paint();
        sw.connect('clicked', () => {
            on = !on;
            paint();
            onToggle(on);
        });
        row.add_child(sw);
        return row;
    }

    _buildChipGrid(items, perRow = 3) {
        const grid = new St.BoxLayout({
            style_class: 'oneui-chip-grid',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        for (let i = 0; i < items.length; i += perRow) {
            const slice = items.slice(i, i + perRow);
            const row = new St.BoxLayout({style_class: 'oneui-chip-row', x_expand: true});
            row.layout_manager.homogeneous = true;
            for (const item of slice) {
                const chip = new St.Button({
                    style_class: item.active ? 'oneui-chip oneui-chip-active' : 'oneui-chip',
                    label: item.label,
                    x_expand: true,
                });
                chip.connect('clicked', () => item.onClick());
                row.add_child(chip);
            }
            for (let pad = slice.length; pad < perRow; pad++)
                row.add_child(new St.Widget({x_expand: true}));
            grid.add_child(row);
        }
        return grid;
    }

    // ---- Bluetooth ---------------------------------------------------------------

    _btFetch(callback) {
        Gio.DBus.system.call(
            'org.bluez', '/', 'org.freedesktop.DBus.ObjectManager', 'GetManagedObjects',
            null, null, Gio.DBusCallFlags.NONE, 3000, null,
            (conn, res) => {
                try {
                    const [objects] = conn.call_finish(res).recursiveUnpack();
                    let adapter = null;
                    let powered = false;
                    const devices = [];
                    for (const [path, ifaces] of Object.entries(objects)) {
                        const a = ifaces['org.bluez.Adapter1'];
                        if (a && !adapter) {
                            adapter = path;
                            powered = Boolean(a.Powered);
                        }
                        const d = ifaces['org.bluez.Device1'];
                        if (d?.Paired) {
                            // BlueZ publishes Battery1 only for devices that report a level.
                            const level = ifaces['org.bluez.Battery1']?.Percentage;
                            devices.push({
                                path,
                                name: d.Alias || d.Name || d.Address || 'Device',
                                connected: Boolean(d.Connected),
                                icon: d.Icon || '',
                                battery: typeof level === 'number' ? Math.min(Math.max(level, 0), 100) : null,
                            });
                        }
                    }
                    devices.sort((a, b) =>
                        Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name));
                    callback({adapter, powered, devices, busy: [...this._btBusy]});
                } catch (e) {
                    callback({error: true, powered: false, devices: [], busy: []});
                }
            });
    }

    _btSetPower(adapter, on, done) {
        if (!adapter) {
            done();
            return;
        }
        Gio.DBus.system.call(
            'org.bluez', adapter, 'org.freedesktop.DBus.Properties', 'Set',
            new GLib.Variant('(ssv)', ['org.bluez.Adapter1', 'Powered', new GLib.Variant('b', on)]),
            null, Gio.DBusCallFlags.NONE, 5000, null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    log(`One UI could not switch Bluetooth: ${e.message}`);
                }
                done();
            });
    }

    _btToggleDevice(device, refresh) {
        this._btBusy.add(device.path);
        refresh();
        Gio.DBus.system.call(
            'org.bluez', device.path, 'org.bluez.Device1', device.connected ? 'Disconnect' : 'Connect',
            null, null, Gio.DBusCallFlags.NONE, 30000, null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    log(`One UI Bluetooth ${device.name}: ${e.message}`);
                }
                this._btBusy?.delete(device.path);
                refresh();
            });
    }

    _buildBluetoothView() {
        const {panel, body} = this._buildMiniShell('Bluetooth', ['bluetooth']);
        const list = this._buildMiniGroup();
        body.add_child(list);

        let refresh = () => {};
        refresh = this._liveList(list, cb => this._btFetch(cb), data => {
            let sub = data.powered ? 'On' : 'Off';
            if (data.error)
                sub = 'Unavailable';
            list.add_child(this._buildMiniSwitchRow('Bluetooth', sub, Boolean(data.powered), on => {
                this._btSetPower(data.adapter, on, () => refresh());
            }));
            if (data.error) {
                list.add_child(this._buildMiniNote('Bluetooth is not available on this computer.'));
                return;
            }
            if (!data.powered) {
                list.add_child(this._buildMiniNote('Turn Bluetooth on to see your paired devices.'));
                return;
            }
            if (data.devices.length === 0)
                list.add_child(this._buildMiniNote('No paired devices. Pair a new one in Settings.'));
            for (const device of data.devices) {
                const busy = data.busy.includes(device.path);
                let status = 'Paired';
                if (busy)
                    status = 'Connecting…';
                else if (device.connected)
                    status = device.battery === null ? 'Connected' : `Connected · ${device.battery}%`;
                list.add_child(this._buildMiniRow({
                    icon: `${device.icon || 'bluetooth-active'}-symbolic`,
                    fallback: 'bluetooth-active-symbolic',
                    title: device.name,
                    sub: status,
                    selected: device.connected,
                    onClick: busy ? null : () => this._btToggleDevice(device, refresh),
                }));
            }
        }, 1200);
        return panel;
    }

    // ---- Wi-Fi -------------------------------------------------------------------

    _ssidOf(ap) {
        const bytes = ap.get_ssid();
        return bytes ? (NM.utils_ssid_to_utf8(bytes.get_data()) ?? '') : '';
    }

    _wifiFetch(callback) {
        const nm = this._nm;
        if (!nm) {
            callback({ready: false});
            return;
        }
        const dev = this._nmDevices(NM.DeviceType.WIFI)[0];
        if (!dev) {
            callback({ready: true, hasDevice: false});
            return;
        }
        const saved = nm.get_connections().filter(c => c.get_setting_wireless());
        const activeAp = dev.get_active_access_point();
        const activeSsid = activeAp ? this._ssidOf(activeAp) : '';
        const best = new Map();
        for (const ap of dev.get_access_points()) {
            const ssid = this._ssidOf(ap);
            if (!ssid)
                continue;
            const strength = ap.get_strength();
            const entry = {
                ssid,
                level: strength >= 75 ? 3 : strength >= 50 ? 2 : strength >= 25 ? 1 : 0,
                strength,
                secured: ap.get_flags() !== 0 || ap.get_wpa_flags() !== 0 || ap.get_rsn_flags() !== 0,
                saved: saved.some(c => ap.connection_valid(c)),
                active: ssid === activeSsid,
            };
            const prev = best.get(ssid);
            if (!prev || entry.strength > prev.strength)
                best.set(ssid, entry);
        }
        const networks = [...best.values()]
            .sort((a, b) => Number(b.active) - Number(a.active) || b.strength - a.strength)
            .slice(0, 7)
            .map(({strength, ...rest}) => rest);
        callback({ready: true, hasDevice: true, enabled: nm.wireless_enabled, networks, busy: this._wifiBusy});
    }

    _wifiConnect(network, refresh) {
        const nm = this._nm;
        const dev = this._nmDevices(NM.DeviceType.WIFI)[0];
        if (!nm || !dev)
            return;
        if (network.active) {
            this._wifiBusy = network.ssid;
            refresh();
            dev.disconnect_async(null, (d, res) => {
                try {
                    d.disconnect_finish(res);
                } catch (e) {
                    log(`One UI could not disconnect Wi-Fi: ${e.message}`);
                }
                this._wifiBusy = '';
                refresh();
            });
            return;
        }
        const ap = dev.get_access_points().find(a => this._ssidOf(a) === network.ssid);
        const conn = ap ? nm.get_connections().find(c => c.get_setting_wireless() && ap.connection_valid(c)) : null;
        if (!ap || !conn) {
            this._openSettings('wifi');
            return;
        }
        this._wifiBusy = network.ssid;
        refresh();
        nm.activate_connection_async(conn, dev, ap.get_path(), null, (client, res) => {
            try {
                client.activate_connection_finish(res);
            } catch (e) {
                log(`One UI could not join ${network.ssid}: ${e.message}`);
            }
            this._wifiBusy = '';
            refresh();
        });
    }

    _buildWifiView() {
        const {panel, body} = this._buildMiniShell('Wi-Fi', ['wifi']);
        const list = this._buildMiniGroup();
        body.add_child(list);

        let delayedId = 0;
        list.connect('destroy', () => {
            if (delayedId) {
                GLib.source_remove(delayedId);
                delayedId = 0;
            }
        });

        const dev = this._nmDevices(NM.DeviceType.WIFI)[0];
        dev?.request_scan_async(null, (d, res) => {
            try {
                d.request_scan_finish(res);
            } catch (e) {
                // Scanned too recently, or the radio is off.
            }
        });

        let refresh = () => {};
        refresh = this._liveList(list, cb => this._wifiFetch(cb), data => {
            if (!data.ready) {
                list.add_child(this._buildMiniNote('Waiting for the network service…'));
                return;
            }
            if (!data.hasDevice) {
                list.add_child(this._buildMiniNote('No Wi-Fi adapter found on this computer.'));
                return;
            }
            list.add_child(this._buildMiniSwitchRow('Wi-Fi', data.enabled ? 'On' : 'Off', data.enabled, on => {
                this._setWifi(on);
                if (delayedId)
                    GLib.source_remove(delayedId);
                delayedId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
                    delayedId = 0;
                    refresh();
                    return GLib.SOURCE_REMOVE;
                });
            }));
            if (!data.enabled) {
                list.add_child(this._buildMiniNote('Turn Wi-Fi on to see nearby networks.'));
                return;
            }
            if (data.networks.length === 0)
                list.add_child(this._buildMiniNote('Looking for networks…'));
            for (const network of data.networks) {
                let status = 'Open';
                if (data.busy === network.ssid)
                    status = network.active ? 'Disconnecting…' : 'Connecting…';
                else if (network.active)
                    status = 'Connected';
                else if (network.saved)
                    status = 'Saved';
                else if (network.secured)
                    status = 'Secured';
                const level = ['weak', 'ok', 'good', 'excellent'][network.level];
                list.add_child(this._buildMiniRow({
                    icon: `network-wireless-signal-${level}-symbolic`,
                    fallback: 'network-wireless-symbolic',
                    title: network.ssid,
                    sub: status,
                    selected: network.active,
                    onClick: data.busy ? null : () => this._wifiConnect(network, refresh),
                }));
            }
        }, 2000);
        return panel;
    }

    // ---- Ethernet ----------------------------------------------------------------

    _ethernetFetch(callback) {
        if (!this._nm) {
            callback({ready: false});
            return;
        }
        const state = this._ethernetState();
        if (!state) {
            callback({ready: true, hasDevice: false});
            return;
        }
        const ip4 = state.dev.get_ip4_config?.();
        callback({
            ready: true,
            hasDevice: true,
            active: state.active,
            text: state.text,
            address: ip4?.get_addresses()?.[0]?.get_address() ?? '',
            gateway: ip4?.get_gateway?.() ?? '',
            speed: state.dev.get_speed?.() ?? 0,
            name: state.dev.get_active_connection?.()?.get_id?.() ?? '',
        });
    }

    _buildEthernetView() {
        const {panel, body} = this._buildMiniShell('Ethernet', ['network']);
        const list = this._buildMiniGroup();
        body.add_child(list);

        let delayedId = 0;
        list.connect('destroy', () => {
            if (delayedId) {
                GLib.source_remove(delayedId);
                delayedId = 0;
            }
        });

        let refresh = () => {};
        refresh = this._liveList(list, cb => this._ethernetFetch(cb), data => {
            if (!data.ready) {
                list.add_child(this._buildMiniNote('Waiting for the network service…'));
                return;
            }
            if (!data.hasDevice) {
                list.add_child(this._buildMiniNote('No Ethernet adapter found on this computer.'));
                return;
            }
            list.add_child(this._buildMiniSwitchRow('Ethernet', data.text, data.active, on => {
                this._setEthernet(on);
                if (delayedId)
                    GLib.source_remove(delayedId);
                delayedId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
                    delayedId = 0;
                    refresh();
                    return GLib.SOURCE_REMOVE;
                });
            }));
            if (!data.active)
                return;
            list.add_child(this._buildMiniInfoRow('Connection', data.name));
            list.add_child(this._buildMiniInfoRow('IP address', data.address));
            list.add_child(this._buildMiniInfoRow('Gateway', data.gateway));
            if (data.speed > 0)
                list.add_child(this._buildMiniInfoRow('Speed', `${data.speed} Mbit/s`));
        }, 1500);
        return panel;
    }

    // ---- DNS ---------------------------------------------------------------------

    _dnsChoose(provider, refresh) {
        if (this._dnsBusy)
            return;
        if (provider) {
            this._prefs.dnsProvider = provider.id;
            this._savePrefs();
        }
        this._dnsBusy = true;
        this._dnsFailed = false;
        refresh();
        this._setDns(provider, ok => {
            this._dnsBusy = false;
            this._dnsFailed = !ok;
            refresh();
        });
    }

    _buildDnsView() {
        const {panel, body} = this._buildMiniShell('DNS', ['network']);
        const list = this._buildMiniGroup();
        body.add_child(list);

        let refresh = () => {};
        refresh = this._liveList(list, cb => cb({
            ready: Boolean(this._nm),
            state: this._dnsState(),
            busy: this._dnsBusy,
            failed: this._dnsFailed,
        }), data => {
            if (!data.ready || !data.state) {
                list.add_child(this._buildMiniNote(
                    data.ready ? 'No active network connection.' : 'Waiting for the network service…'));
                return;
            }
            const {mode, provider, servers} = data.state;

            const currentName = mode === 'auto' ? 'Automatic' : (provider?.name ?? 'Custom');
            list.add_child(this._buildMiniSection('Current DNS'));
            list.add_child(this._buildMiniRow({
                icon: mode === 'auto' ? DNS_AUTO_ICON : DNS_PROVIDER_ICON,
                title: servers.length ? servers.join(' · ') : 'None reported',
                sub: data.busy ? 'Applying…' : currentName,
            }));

            list.add_child(this._buildMiniSection('Change'));
            const choose = p => data.busy ? null : () => this._dnsChoose(p, refresh);
            list.add_child(this._buildMiniRow({
                title: 'Automatic',
                sub: 'Use the servers your router hands out',
                selected: mode === 'auto',
                onClick: choose(null),
            }));
            for (const p of DNS_PROVIDERS) {
                list.add_child(this._buildMiniRow({
                    title: p.name,
                    sub: p.v4.join(' · '),
                    selected: mode === 'provider' && provider?.id === p.id,
                    onClick: choose(p),
                }));
            }
            if (mode === 'custom') {
                list.add_child(this._buildMiniRow({
                    title: 'Custom',
                    sub: 'Set in Settings. Pick a row above to replace it.',
                    selected: true,
                }));
            }
            if (data.failed) {
                list.add_child(this._buildMiniNote(
                    "That change didn't go through. You can set DNS in Settings."));
            }
        }, 1500);
        return panel;
    }

    // ---- Displays and orientation ------------------------------------------------

    _displayFetch(callback) {
        this._getDisplayState(state => callback(state ? describeDisplays(state) : {ok: false}));
    }

    _buildDisplaysView() {
        const {panel, body} = this._buildMiniShell('Displays', ['display']);
        const group = this._buildMiniGroup();
        body.add_child(group);

        this._liveList(group, cb => this._displayFetch(cb), data => {
            if (!data.ok) {
                group.add_child(this._buildMiniNote('Display settings are not available right now.'));
                return;
            }
            if (!data.single) {
                group.add_child(this._buildMiniNote(
                    'More than one screen is connected. Arrange and configure them in Settings.'));
                return;
            }
            group.add_child(this._buildMiniRow({
                icon: 'video-display-symbolic',
                title: `${data.width} × ${data.height}`,
                sub: `${formatRefresh(data.refresh)} · ${Math.round(data.scale * 100)}% scale`,
            }));

            group.add_child(this._buildMiniSection('Resolution'));
            group.add_child(this._buildChipGrid(data.resolutions.map(r => ({
                label: `${r.w} × ${r.h}`,
                active: r.w === data.width && r.h === data.height,
                onClick: () => this._applyDisplayChange({mode: {width: r.w, height: r.h}}),
            })), 2));

            if (data.refreshes.length > 1) {
                group.add_child(this._buildMiniSection('Refresh rate'));
                group.add_child(this._buildChipGrid(data.refreshes.map(rate => ({
                    label: formatRefresh(rate),
                    active: Math.abs(rate - data.refresh) < 0.005,
                    onClick: () => this._applyDisplayChange(
                        {mode: {width: data.width, height: data.height, refresh: rate}}),
                })), 3));
            }

            if (data.scales.length > 1) {
                group.add_child(this._buildMiniSection('Scale'));
                group.add_child(this._buildChipGrid(data.scales.map(s => ({
                    label: `${Math.round(s * 100)}%`,
                    active: Math.abs(s - data.scale) < 0.001,
                    onClick: () => this._applyDisplayChange({scale: s}),
                })), 3));
            }
            group.add_child(this._buildMiniNote('GNOME asks you to confirm a change and reverts it if you do not.'));
        }, 3000);
        return panel;
    }

    _buildOrientationView() {
        const {panel, body} = this._buildMiniShell('Orientation', ['display']);
        const group = this._buildMiniGroup();
        body.add_child(group);

        this._liveList(group, cb => this._displayFetch(cb), data => {
            if (!data.ok) {
                group.add_child(this._buildMiniNote('Display settings are not available right now.'));
                return;
            }
            if (!data.single) {
                group.add_child(this._buildMiniNote(
                    'More than one screen is connected. Rotate them in Settings.'));
                return;
            }
            group.add_child(this._buildChipGrid(ORIENTATIONS.map(([transform, name]) => ({
                label: name,
                active: transform === data.transform,
                onClick: () => this._applyDisplayChange({transform}),
            })), 2));
            group.add_child(this._buildMiniNote('GNOME asks you to confirm a change and reverts it if you do not.'));
        }, 3000);
        return panel;
    }

    // ---- Notifications shade -----------------------------------------------------
}
