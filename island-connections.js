// Notification Island v16: transient Bluetooth accessory connection alerts.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

/**
 * Mixin: watches BlueZ device connection state and presents changes through
 * the existing notification arbiter. A baseline snapshot prevents devices
 * already connected when the extension starts from generating false alerts.
 */
export class ConnectionsMixin {
    _startConnections() {
        this._bluetoothStates = new Map();
        this._pendingBluetooth = new Map();
        this._bluetoothAlertDelayIds = new Map();
        this._bluetoothBatteryRetryIds = new Map();
        this._bluetoothReady = false;
        this._bluetoothInterfacesSignalId = 0;

        this._bluetoothSignalId = Gio.DBus.system.signal_subscribe(
            'org.bluez',
            'org.freedesktop.DBus.Properties',
            'PropertiesChanged',
            null,
            null,
            Gio.DBusSignalFlags.NONE,
            (_connection, _sender, path, _interface, _signal, params) => {
                this._onBluetoothProperties(path, params);
            });

        this._bluetoothInterfacesSignalId = Gio.DBus.system.signal_subscribe(
            'org.bluez',
            'org.freedesktop.DBus.ObjectManager',
            'InterfacesAdded',
            '/',
            null,
            Gio.DBusSignalFlags.NONE,
            (_connection, _sender, _path, _interface, _signal, params) => {
                try {
                    const [devicePath, interfaces] = params.deepUnpack();
                    const percentage = interfaces['org.bluez.Battery1']?.Percentage;
                    if (percentage !== undefined)
                        this._applyBluetoothBattery(devicePath,
                            this._unpackBluetoothValue(percentage));
                } catch (error) {
                    // Ignore malformed object-manager signals.
                }
            });

        Gio.DBus.system.call(
            'org.bluez',
            '/',
            'org.freedesktop.DBus.ObjectManager',
            'GetManagedObjects',
            null,
            GLib.VariantType.new('(a{oa{sa{sv}}})'),
            Gio.DBusCallFlags.NONE,
            5000,
            this._cancellable,
            (connection, result) => {
                try {
                    const [objects] = connection.call_finish(result).deepUnpack();
                    this._seedBluetoothStates(objects);
                } catch (error) {
                    if (!this._cancellable?.is_cancelled())
                        console.debug(`[Notification Island] Bluetooth monitor unavailable: ${error.message}`);
                    this._bluetoothReady = true;
                }
            });
    }

    _stopConnections() {
        if (this._bluetoothSignalId) {
            Gio.DBus.system.signal_unsubscribe(this._bluetoothSignalId);
            this._bluetoothSignalId = 0;
        }
        if (this._bluetoothInterfacesSignalId) {
            Gio.DBus.system.signal_unsubscribe(this._bluetoothInterfacesSignalId);
            this._bluetoothInterfacesSignalId = 0;
        }
        this._bluetoothStates?.clear();
        this._pendingBluetooth?.clear();
        this._clearBluetoothTimers(this._bluetoothAlertDelayIds);
        this._clearBluetoothTimers(this._bluetoothBatteryRetryIds);
        this._bluetoothAlertDelayIds?.clear();
        this._bluetoothBatteryRetryIds?.clear();
        this._bluetoothReady = false;
    }

    _clearBluetoothTimers(timers) {
        for (const sourceId of timers?.values() ?? [])
            GLib.Source.remove(sourceId);
    }

    _clearBluetoothTimer(timers, path) {
        const sourceId = timers?.get(path);
        if (!sourceId)
            return;
        GLib.Source.remove(sourceId);
        timers.delete(path);
    }

    _unpackBluetoothValue(value) {
        try {
            return value?.deepUnpack ? value.deepUnpack() : value;
        } catch (error) {
            return value;
        }
    }

    _readBluetoothProperties(properties = {}) {
        const name = this._unpackBluetoothValue(properties.Name);
        const alias = this._unpackBluetoothValue(properties.Alias);
        return {
            connected: Boolean(this._unpackBluetoothValue(properties.Connected)),
            name: String(name ?? '').trim() || String(alias ?? '').trim() || 'Bluetooth device',
            icon: this._unpackBluetoothValue(properties.Icon) ?? 'bluetooth-active-symbolic',
            battery: null,
        };
    }

    _seedBluetoothStates(objects) {
        if (!this._bluetoothStates)
            return;

        for (const [path, interfaces] of Object.entries(objects ?? {})) {
            const device = interfaces['org.bluez.Device1'];
            if (!device)
                continue;
            const state = this._readBluetoothProperties(device);
            const battery = interfaces['org.bluez.Battery1']?.Percentage;
            if (battery !== undefined)
                state.battery = this._unpackBluetoothValue(battery);
            state.nextBatteryReminder = state.connected
                ? this._nextBluetoothBatteryThreshold(state.battery)
                : null;
            this._bluetoothStates.set(path, state);
        }

        this._bluetoothReady = true;
        for (const [path, state] of this._pendingBluetooth) {
            const previous = this._bluetoothStates.get(path);
            const merged = {
                ...previous,
                ...state,
                name: state.name === 'Bluetooth device' ? previous?.name ?? state.name : state.name,
                icon: state.icon === 'bluetooth-active-symbolic' ? previous?.icon ?? state.icon : state.icon,
                battery: state.battery ?? previous?.battery ?? null,
                nextBatteryReminder: state.connected
                    ? (state.nextBatteryReminder ?? this._nextBluetoothBatteryThreshold(
                        state.battery ?? previous?.battery))
                    : null,
            };
            this._bluetoothStates.set(path, merged);
            if (previous && previous.connected !== merged.connected)
                this._showBluetoothChange(path, merged);
            else if (!previous && merged.connected)
                this._showBluetoothChange(path, merged);
        }
        this._pendingBluetooth.clear();
    }

    _onBluetoothProperties(path, params) {
        if (!this._bluetoothStates || !path)
            return;

        let interfaceName;
        let changed;
        try {
            [interfaceName, changed] = params.deepUnpack();
        } catch (error) {
            return;
        }
        if (interfaceName === 'org.bluez.Battery1' &&
            Object.prototype.hasOwnProperty.call(changed, 'Percentage')) {
            const previous = this._bluetoothStates.get(path);
            if (!previous)
                return;
            const battery = this._unpackBluetoothValue(changed.Percentage);
            this._applyBluetoothBattery(path, battery);
            return;
        }

        if (interfaceName !== 'org.bluez.Device1' ||
            !Object.prototype.hasOwnProperty.call(changed, 'Connected'))
            return;

        const previous = this._bluetoothStates.get(path);
        const state = {
            ...previous,
            ...this._readBluetoothProperties({...previous, ...changed}),
            battery: previous?.battery ?? null,
            nextBatteryReminder: previous?.connected
                ? previous.nextBatteryReminder
                : (Boolean(this._unpackBluetoothValue(changed.Connected))
                    ? this._nextBluetoothBatteryThreshold(previous?.battery)
                    : null),
        };

        if (!state.connected) {
            this._clearBluetoothTimer(this._bluetoothAlertDelayIds, path);
            this._clearBluetoothTimer(this._bluetoothBatteryRetryIds, path);
        }

        if (state.connected && (!previous || !previous.connected))
            this._lastBluetoothConnectAt = GLib.get_monotonic_time() / 1000;

        if (!this._bluetoothReady) {
            this._pendingBluetooth.set(path, state);
            return;
        }

        this._bluetoothStates.set(path, state);
        if (previous && previous.connected !== state.connected)
            this._showBluetoothChange(path, state);
        else if (!previous && state.connected)
            this._showBluetoothChange(path, state);
    }

    _showBluetoothChange(path, state) {
        if (!this._canPopup()) {
            this._clearBluetoothTimer(this._bluetoothAlertDelayIds, path);
            return;
        }

        const present = () => {
            const latest = this._bluetoothStates?.get(path);
            if (!latest || latest.connected !== state.connected || !this._canPopup())
                return;

            const connected = latest.connected;
            const title = `${latest.name || 'Bluetooth device'} ⦁ ${connected ? 'Connected' : 'Disconnected'}`;
            this._enqueue({
                key: `bluetooth|${path}|${connected ? 'connected' : 'disconnected'}`,
                source: 'bluetooth',
                type: 'connection',
                priority: 3,
                staleTtlMs: 4000,
                data: {
                    iconName: latest.icon || 'bluetooth-active-symbolic',
                    app: 'Bluetooth',
                    title,
                    body: connected
                        ? Number.isFinite(latest.battery) ? `${latest.battery}%` : 'Battery unavailable'
                        : '',
                },
                critical: false,
                timeout: this._ms('drive-seconds'),
                onActivate: null,
            });
        };

        const complete = () => {
            this._clearBluetoothTimer(this._bluetoothAlertDelayIds, path);
            if (!state.connected) {
                this._clearBluetoothTimer(this._bluetoothBatteryRetryIds, path);
                present();
                return;
            }

            this._readBluetoothBattery(path, true);
            const sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                this._bluetoothAlertDelayIds?.delete(path);
                present();
                return GLib.SOURCE_REMOVE;
            });
            this._bluetoothAlertDelayIds?.set(path, sourceId);
        };

        if (state.name !== 'Bluetooth device') {
            complete();
            return;
        }

        // BlueZ often emits Connected before Name and Alias are available in
        // the property-change payload. Read the full device properties first.
        Gio.DBus.system.call(
            'org.bluez', path, 'org.freedesktop.DBus.Properties', 'GetAll',
            new GLib.Variant('(s)', ['org.bluez.Device1']),
            GLib.VariantType.new('(a{sv})'), Gio.DBusCallFlags.NONE, 2000,
            this._cancellable,
            (connection, result) => {
                try {
                    const [properties] = connection.call_finish(result).deepUnpack();
                    const latest = this._bluetoothStates?.get(path);
                    if (latest && latest.connected === state.connected) {
                        const details = this._readBluetoothProperties(properties);
                        if (details.name !== 'Bluetooth device')
                            latest.name = details.name;
                        if (details.icon !== 'bluetooth-active-symbolic')
                            latest.icon = details.icon;
                    }
                } catch (error) {
                    // Fall back to the best name available in the signal.
                }

                complete();
            });
    }

    _readBluetoothBattery(path, connected, waitedMs = 0) {
        if (!connected)
            return;

        Gio.DBus.system.call(
            'org.bluez', path, 'org.freedesktop.DBus.Properties', 'GetAll',
            new GLib.Variant('(s)', ['org.bluez.Battery1']),
            GLib.VariantType.new('(a{sv})'), Gio.DBusCallFlags.NONE, 1500,
            this._cancellable,
            (connection, result) => {
                try {
                    const [properties] = connection.call_finish(result).deepUnpack();
                    const latest = this._bluetoothStates?.get(path);
                    if (latest?.connected && properties.Percentage !== undefined) {
                        const battery = this._unpackBluetoothValue(properties.Percentage);
                        if (Number.isFinite(battery)) {
                            this._applyBluetoothBattery(path, battery);
                            return;
                        }
                    }
                    this._scheduleBluetoothBatteryRetry(path, waitedMs);
                } catch (error) {
                    this._scheduleBluetoothBatteryRetry(path, waitedMs);
                }
            });
    }

    _scheduleBluetoothBatteryRetry(path, waitedMs) {
        const latest = this._bluetoothStates?.get(path);
        if (!latest?.connected || waitedMs >= 1000)
            return;

        this._clearBluetoothTimer(this._bluetoothBatteryRetryIds, path);
        const sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            this._bluetoothBatteryRetryIds?.delete(path);
            this._readBluetoothBattery(path, true, waitedMs + 200);
            return GLib.SOURCE_REMOVE;
        });
        this._bluetoothBatteryRetryIds?.set(path, sourceId);
    }

    _applyBluetoothBattery(path, battery) {
        const previous = this._bluetoothStates?.get(path);
        if (!previous || !Number.isFinite(battery))
            return;

        this._clearBluetoothTimer(this._bluetoothBatteryRetryIds, path);
        let nextBatteryReminder = previous.nextBatteryReminder;
        if (previous.connected) {
            if (!Number.isFinite(previous.battery) || !Number.isFinite(nextBatteryReminder)) {
                nextBatteryReminder = this._nextBluetoothBatteryThreshold(battery);
            } else if (battery < previous.battery && battery <= nextBatteryReminder) {
                this._showBluetoothBatteryReminder(path, previous, battery, nextBatteryReminder);
                nextBatteryReminder = this._nextBluetoothBatteryThreshold(battery);
            }
        } else {
            nextBatteryReminder = null;
        }

        const state = {...previous, battery, nextBatteryReminder};
        this._bluetoothStates.set(path, state);
        this._updateBluetoothBattery(path, state);
    }

    _nextBluetoothBatteryThreshold(percent) {
        if (!Number.isFinite(percent) || percent <= 0)
            return null;
        return Math.max(0, Math.ceil(percent / 10) * 10 - 10);
    }

    _showBluetoothBatteryReminder(path, device, percent, threshold) {
        if (!this._canPopup())
            return;

        this._enqueue({
            key: `bluetooth|${path}|battery|${threshold}`,
            source: 'bluetooth',
            type: 'connection',
            priority: 3,
            staleTtlMs: 4000,
            data: {
                iconName: device.icon || 'bluetooth-active-symbolic',
                app: 'Bluetooth',
                title: `${device.name || 'Bluetooth device'} ⦁ Connected`,
                body: `${percent}%`,
            },
            critical: false,
            timeout: this._ms('drive-seconds'),
            onActivate: null,
        });
    }

    _updateBluetoothBattery(path, state) {
        if (!state.connected || !Number.isFinite(state.battery))
            return;

        const key = `bluetooth|${path}|connected`;
        const alertId = this._alertIdFor(key);
        const item = this._alertItems?.get(alertId);
        if (!item)
            return;

        item.data.body = `${state.battery}%`;
        this._enqueue(item);
    }
}
