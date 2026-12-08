// Notification Island v16 (One UI 9.5 Top Bar & Panels): GNOME Shell 50
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {TopBar} from './topbar.js';
import {OneUIPanelManager} from './panels.js';

import {EASE_OUT_BACK, EASE_OUT_EXPO, LOG} from './island-constants.js';
import {PillMixin} from './island-pill.js';
import {QueueMixin} from './island-queue.js';
import {IdleMixin} from './island-idle.js';
import {NotificationsMixin} from './island-notifications.js';
import {OsdMixin} from './island-osd.js';
import {DrivesMixin} from './island-drives.js';
import {ConnectionsMixin} from './island-connections.js';
import {MediaMixin} from './island-media.js';
import {CompactMixin} from './island-compact.js';
import {ArtMixin} from './island-art.js';
import {ActivityArbiter} from './island-arbiter.js';

// The island is split by concern into mixins. Each mixin's methods are copied
// onto the extension prototype, so every `this._method()` call and all state on
// the instance behave exactly as they did in the single-file version.
// Defining the same method name in two modules is a bug, so it throws on load.
function applyMixins(target, ...mixins) {
    for (const mixin of mixins) {
        for (const key of Reflect.ownKeys(mixin.prototype)) {
            if (key === 'constructor')
                continue;
            if (Object.prototype.hasOwnProperty.call(target.prototype, key))
                throw new Error(`${LOG} duplicate method ${String(key)} in ${mixin.name}`);
            Object.defineProperty(target.prototype, key,
                Object.getOwnPropertyDescriptor(mixin.prototype, key));
        }
    }
}

export default class NotificationIslandExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._arbiter = new ActivityArbiter({now: () => this._now()});

        this._kind = null;
        this._popup = false;
        this._current = null;
        this._alertItems = new Map();
        this._currentAlertId = null;
        this._currentAlertRevision = 0;
        this._onActivate = null;
        this._timeoutId = 0;
        this._viewSwapId = 0;
        this._timerHasDuration = false;
        this._timerRemainingMs = 0;
        this._timerDeadline = 0;
        this._radius = -1;
        this._controlsRevealed = false;
        this._cancellable = new Gio.Cancellable();
        this._mediaCaps = [true, true, true];
        this._osdFraction = 0;
        this._clockId = 0;
        this._sleepSubId = 0;
        this._unreadIndicator = null;
        this._unreadIds = [];
        this._unreadModeId = 0;

        this._hoverArmed = true;
        this._hoverExpandId = 0;
        this._hoverExitId = 0;
        this._activityHoverExpandId = 0;
        this._activityScrollRemainder = 0;

        this._sourceIds = new Map();
        this._bluetoothStates = new Map();
        this._pendingBluetooth = new Map();
        this._bluetoothReady = false;
        this._bluetoothSignalId = 0;
        this._bluetoothInterfacesSignalId = 0;
        this._lastBluetoothConnectAt = 0;
        this._bannerBin = null;

        this._players = new Map();
        this._mediaEntry = null;
        this._mediaPopupEntry = null;
        this._lingerId = 0;
        this._waveId = 0;
        this._waveBars = [];
        this._artUrl = '';
        this._artFiles = new Map();

        this._desktopSettings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.notifications',
        });

        this._interfaceSettings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.interface',
        });
        this._interfaceId = this._interfaceSettings.connect(
            'changed::clock-format', () => this._updateIdleTime());

        this._buildPill();

        this._panelManager = new OneUIPanelManager(
            this._settings,
            (iconName, label, fraction) => {
                this._onOsd(iconName, label, fraction, 1);
            },
            () => {
                const entry = this._pickActive();
                return entry?.snap ? {
                    name: entry.name,
                    ...this._displayMediaSnapshot(entry),
                    reportPosition: position => this._updateMediaPosition(entry, position),
                } : null;
            },
        );
        this._safely('oneui panels', () => this._panelManager.enable());
        this._panelManager.onModesChanged(() => this._updateIdleModes());
        this._bannersId = this._desktopSettings.connect(
            'changed::show-banners', () => this._updateIdleModes());

        this._topBar = new TopBar(this._settings, this._panelManager);
        this._safely('top bar', () => this._topBar.enable());

        this._themeContext = St.ThemeContext.get_for_stage(global.stage);
        this._scaleId = this._themeContext.connect('notify::scale-factor', () => this._rescale());

        this._settingsId = this._settings.connect('changed', (_s, key) => {
            this._onSettingChanged(key);
        });

        this._safely('idle', () => this._startIdle());
        this._safely('notifications', () => this._startNotifications());
        this._safely('unread', () => this._startUnread());
        this._safely('osd', () => this._startOsd());
        this._safely('drives', () => this._startDrives());
        this._safely('connections', () => this._startConnections());
        this._safely('media', () => this._startMpris());

        this._updateRest();
        this._updateIdleModes();
    }

    disable() {
        this._clearTimer();
        this._removeSource('_hoverExpandId');
        this._removeSource('_hoverExitId');
        this._removeSource('_activityHoverExpandId');
        this._removeSource('_viewSwapId');
        this._removeSource('_lingerId');
        this._removeSource('_waveId');
        this._removeSource('_clockId');
        this._cancellable?.cancel();

        if (this._scaleId) {
            this._themeContext?.disconnect(this._scaleId);
            this._scaleId = 0;
        }
        this._themeContext = null;

        if (this._interfaceId) {
            this._interfaceSettings?.disconnect(this._interfaceId);
            this._interfaceId = 0;
        }
        this._interfaceSettings = null;

        if (this._bannersId) {
            this._desktopSettings?.disconnect(this._bannersId);
            this._bannersId = 0;
        }

        if (this._settingsId) {
            this._settings?.disconnect(this._settingsId);
            this._settingsId = 0;
        }

        this._safely('idle', () => this._stopIdle());
        this._safely('notifications', () => this._stopNotifications());
        this._safely('unread', () => this._stopUnread());
        this._safely('osd', () => this._stopOsd());
        this._safely('drives', () => this._stopDrives());
        this._safely('connections', () => this._stopConnections());
        this._safely('media', () => this._stopMpris());
        this._safely('top bar', () => this._topBar?.disable());
        this._topBar = null;
        this._safely('oneui panels', () => this._panelManager?.disable());
        this._panelManager = null;

        for (const bubble of Object.values(this._activityBubbles ?? {})) {
            Main.layoutManager.removeChrome(bubble);
            bubble.destroy();
        }
        this._activityBubbles = null;
        this._activityBubbleIcons = null;

        if (this._pill) {
            this._pill.remove_all_transitions();
            Main.layoutManager.removeChrome(this._pill);
            this._pill.destroy();
            this._pill = null;
        }

        this._views = null;
        this._notifIcon = this._notifApp = this._notifTitle = this._notifBody = null;
        this._mediaArt = this._mediaArtIcon = this._mediaTitle = this._mediaArtist = null;
        this._mediaPlayIcon = this._mediaControls = this._mediaButtons = null;
        this._compactArt = this._compactArtIcon = this._wave = null;
        this._idleView = this._idleTime = this._idleDot = null;
        this._idleModes = this._idleAwakeIcon = this._idleDndIcon = null;
        this._waveBars = null;
        this._osdIcon = this._osdTrack = this._osdFill = this._osdValue = null;

        this._settings = null;
        this._arbiter?.dispose();
        this._arbiter = null;
        this._desktopSettings = null;
        this._cancellable = null;
        this._onActivate = null;
        this._current = null;
        this._alertItems = null;
        this._currentAlertId = null;
        this._currentAlertRevision = 0;
        this._timerHasDuration = false;
        this._timerRemainingMs = 0;
        this._timerDeadline = 0;
        this._mediaEntry = null;
        this._mediaPopupEntry = null;
        this._activityScrollRemainder = 0;
        this._players = null;
        this._sourceIds = null;
        this._bluetoothStates = null;
        this._pendingBluetooth = null;
        this._bluetoothAlertDelayIds = null;
        this._bluetoothBatteryRetryIds = null;
        this._lastBluetoothConnectAt = 0;
        this._artFiles = null;
        this._artUrl = '';
        this._kind = null;
        this._popup = false;
    }

    _safely(label, fn) {
        try {
            fn();
        } catch (e) {
            console.error(`${LOG} ${label} failed`, e);
        }
    }

    _cfgInt(key) { return this._settings.get_int(key); }

    _cfgBool(key) { return this._settings.get_boolean(key); }

    _ms(key) { return Math.round(this._settings.get_double(key) * 1000); }

    _onSettingChanged(key) {
        if (!this._pill)
            return;

        switch (key) {
        case 'font-family':
            this._refreshStyle();
            break;
        case 'top-margin':
            this._applyTopMargin();
            break;
        case 'idle-show-time':
        case 'idle-show-unread':
            this._syncIdleContent();
            break;
        case 'idle-show-modes':
            this._updateIdleModes();
            break;
        case 'idle-enabled':
        case 'capsule-width':
        case 'capsule-height':
        case 'show-in-fullscreen':
            this._updateRest(true);
            break;
        case 'corner-radius':
            this._radius = -1;
            this._updateRadius(true);
            break;
        default:
            break;
        }
    }

    _expandMode() { return this._cfgBool('springy') ? EASE_OUT_BACK : EASE_OUT_EXPO; }

    _now() { return GLib.get_monotonic_time() / 1000; }

    _removeSource(key) {
        if (this[key]) {
            GLib.Source.remove(this[key]);
            this[key] = 0;
        }
    }
}

applyMixins(NotificationIslandExtension, PillMixin, QueueMixin, IdleMixin, NotificationsMixin, OsdMixin, DrivesMixin, ConnectionsMixin, MediaMixin, CompactMixin, ArtMixin);
