// One UI panel manager methods grouped by concern; state stays on OneUIPanelManager.
// Do not disturb and Keep awake: timed modes, persistence across reloads, and the duration sheet.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {MODE_DURATIONS, durationToUntil, formatUntil} from './panels-shared.js';

const NOTIF_SCHEMA = 'org.gnome.desktop.notifications';
const INTERFACE_SCHEMA = 'org.gnome.desktop.interface';
const INHIBIT_APP_ID = 'floatdeck@iroddyan';
const INHIBIT_SUSPEND_IDLE = 4 | 8;

// A timed mode is re-checked at least this often, so a suspend (which pauses GLib's
// monotonic timers) cannot make it overrun by more than this.
const EXPIRY_STEP_MS = 30000;

export class ModesMixin {
    _bootId() {
        try {
            const [ok, bytes] = GLib.file_get_contents('/proc/sys/kernel/random/boot_id');
            return ok ? new TextDecoder().decode(bytes).trim() : '';
        } catch (e) {
            return '';
        }
    }

    _twelveHour() {
        try {
            return this._gsettings(INTERFACE_SCHEMA).get_string('clock-format') === '12h';
        } catch (e) {
            return false;
        }
    }

    // ---- State -------------------------------------------------------------------

    _dndOn() {
        return !this._getGSettingBool(NOTIF_SCHEMA, 'show-banners');
    }

    // Read by the island to draw its idle-capsule glyphs.
    activeModes() {
        return {dnd: this._dndOn(), awake: Boolean(this._keepAwakeWanted)};
    }

    onModesChanged(callback) {
        this._onModesChanged = callback;
    }

    _notifyModes() {
        try {
            this._onModesChanged?.();
        } catch (e) {
            log(`One UI mode listener failed: ${e.message}`);
        }
    }

    _modeStatus(kind) {
        const on = kind === 'dnd' ? this._dndOn() : Boolean(this._keepAwakeWanted);
        const until = on ? ((kind === 'dnd' ? this._prefs.dndUntil : this._prefs.awakeUntil) || 0) : 0;
        let text = 'Off';
        if (on)
            text = until ? `Until ${formatUntil(until, this._twelveHour())}` : 'On';
        return {on, until, text};
    }

    _setMode(kind, on, until = 0) {
        if (kind === 'dnd')
            this._setDnd(on, until);
        else
            this._setKeepAwake(on, until);
    }

    _setDnd(on, until = 0) {
        this._prefs.dndUntil = on ? until : 0;
        this._savePrefs();
        this._setGSettingBool(NOTIF_SCHEMA, 'show-banners', !on);
        this._armModeTimer();
        this._notifyModes();
    }

    // ---- Keep awake: session inhibitor (suspend + idle) ---------------------------

    _setKeepAwake(on, until = 0) {
        this._keepAwakeWanted = on;
        this._prefs.keepAwake = on;
        this._prefs.awakeUntil = on ? until : 0;
        this._prefs.awakeBoot = on ? this._bootId() : '';
        this._savePrefs();
        this._armModeTimer();
        this._notifyModes();

        if (!on) {
            this._releaseInhibit();
            return;
        }
        if (this._inhibitCookie || this._inhibitPending)
            return;
        this._inhibitPending = true;
        Gio.DBus.session.call(
            'org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', 'Inhibit',
            new GLib.Variant('(susu)', [INHIBIT_APP_ID, 0, 'Keep awake', INHIBIT_SUSPEND_IDLE]),
            new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                this._inhibitPending = false;
                try {
                    const [cookie] = conn.call_finish(res).deepUnpack();
                    this._inhibitCookie = cookie;
                    if (!this._keepAwakeWanted)
                        this._releaseInhibit();
                } catch (e) {
                    log(`One UI keep-awake failed: ${e.message}`);
                    if (this._prefs) {
                        this._keepAwakeWanted = false;
                        this._prefs.keepAwake = false;
                        this._prefs.awakeUntil = 0;
                        this._savePrefs();
                        this._notifyModes();
                    }
                }
            });
    }

    _releaseInhibit() {
        if (!this._inhibitCookie)
            return;
        const cookie = this._inhibitCookie;
        this._inhibitCookie = 0;
        Gio.DBus.session.call(
            'org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', 'Uninhibit',
            new GLib.Variant('(u)', [cookie]), null, Gio.DBusCallFlags.NONE, -1, null, null);
    }

    // ---- Persistence and expiry --------------------------------------------------

    // Called once at enable(), after the preferences file has been read.
    _restoreModes() {
        const prefs = this._prefs;
        const now = Date.now();

        if (prefs.dndUntil) {
            if (!this._dndOn()) {
                prefs.dndUntil = 0;
            } else if (prefs.dndUntil <= now) {
                prefs.dndUntil = 0;
                this._setGSettingBool(NOTIF_SCHEMA, 'show-banners', true);
            }
        }

        // The inhibitor dies with the shell, so it is re-taken after a reload. It is only
        // restored within the same boot: a restart should not silently keep the PC awake.
        const sameBoot = Boolean(prefs.awakeBoot) && prefs.awakeBoot === this._bootId();
        const stillValid = !prefs.awakeUntil || prefs.awakeUntil > now;
        if (prefs.keepAwake && sameBoot && stillValid) {
            this._setKeepAwake(true, prefs.awakeUntil || 0);
        } else if (prefs.keepAwake || prefs.awakeUntil) {
            prefs.keepAwake = false;
            prefs.awakeUntil = 0;
            prefs.awakeBoot = '';
        }

        this._savePrefs();
        this._armModeTimer();
        this._watchBanners();
    }

    // Turning banners back on by hand (tile, Settings, another tool) ends a timed DND.
    _watchBanners() {
        const settings = this._gsettings(NOTIF_SCHEMA);
        this._bannersId = settings.connect('changed::show-banners', () => {
            if (!this._dndOn() && this._prefs.dndUntil) {
                this._prefs.dndUntil = 0;
                this._savePrefs();
                this._armModeTimer();
            }
            this._notifyModes();
        });
    }

    _unwatchBanners() {
        if (!this._bannersId)
            return;
        try {
            this._gsettings(NOTIF_SCHEMA).disconnect(this._bannersId);
        } catch (e) {
            // Settings object already gone.
        }
        this._bannersId = 0;
    }

    _armModeTimer() {
        this._clearModeTimer();
        const ends = [this._prefs.dndUntil, this._prefs.awakeUntil].filter(t => t > 0);
        if (ends.length === 0)
            return;
        const wait = Math.min(Math.max(Math.min(...ends) - Date.now(), 500), EXPIRY_STEP_MS);
        this._modeTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, wait, () => {
            this._modeTimerId = 0;
            this._expireModes();
            this._armModeTimer();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearModeTimer() {
        if (!this._modeTimerId)
            return;
        GLib.source_remove(this._modeTimerId);
        this._modeTimerId = 0;
    }

    _expireModes() {
        const now = Date.now();
        let changed = false;
        if (this._prefs.dndUntil && now >= this._prefs.dndUntil) {
            this._setDnd(false);
            changed = true;
        }
        if (this._prefs.awakeUntil && now >= this._prefs.awakeUntil) {
            this._setKeepAwake(false);
            changed = true;
        }
        if (changed && this._activeKind === 'quick-settings' && !this._qsView)
            this.open('quick-settings');
    }

    // ---- Duration sheet ----------------------------------------------------------

    _buildModeView(kind) {
        const dnd = kind === 'dnd';
        const {panel, body} = this._buildMiniShell(
            dnd ? 'Do not disturb' : 'Keep awake', [dnd ? 'notifications' : 'power']);
        const group = this._buildMiniGroup();
        body.add_child(group);

        const status = this._modeStatus(kind);
        const twelve = this._twelveHour();

        let sub = dnd ? 'Notification banners are shown' : 'Your computer sleeps as usual';
        if (status.on) {
            sub = status.until
                ? `Turns off at ${formatUntil(status.until, twelve)}`
                : 'Stays on until you turn it off';
        }
        group.add_child(this._buildMiniRow({
            icon: dnd ? 'notifications-disabled-symbolic' : 'changes-prevent-symbolic',
            title: status.on ? 'On' : 'Off',
            sub,
        }));

        if (status.on) {
            group.add_child(this._buildMiniRow({
                title: 'Turn off',
                onClick: () => {
                    this._setMode(kind, false);
                    this._leaveMini();
                },
            }));
        }

        group.add_child(this._buildMiniSection(status.on ? 'Change duration' : 'Turn on for'));
        for (const choice of MODE_DURATIONS) {
            const until = durationToUntil(choice.ms);
            group.add_child(this._buildMiniRow({
                title: choice.title,
                sub: choice.ms === 0 ? '' : formatUntil(until, twelve),
                selected: status.on && choice.ms === 0 && !status.until,
                onClick: () => {
                    this._setMode(kind, true, until);
                    this._leaveMini();
                },
            }));
        }

        group.add_child(this._buildMiniNote(dnd
            ? 'Banners are hidden but notifications still collect in the shade.'
            : 'Stops the screen from dimming and the computer from suspending.'));
        return panel;
    }
}
