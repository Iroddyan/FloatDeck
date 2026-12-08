// Notification Island: MPRIS activity registration, media view and playback controls.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {EASE_OUT_QUAD, ART_SIZE, PAUSED_LINGER_MS, TIMEOUT_MEDIA_PAUSED_MS, FALLBACK_ART_ICON, MPRIS_PREFIX, MPRIS_PATH, MPRIS_ROOT_IFACE, MPRIS_PLAYER_IFACE} from './island-constants.js';
import {ActivityLane} from './island-activity.js';

const MEDIA_PRIORITY_PLAYING = 4; // Taxonomy Tier 4.
const MEDIA_PRIORITY_PAUSED = 7; // Below every playing player.

/**
 * Mixin: methods are copied onto NotificationIslandExtension.prototype
 * (see applyMixins in extension.js). State lives on the extension instance.
 */
export class MediaMixin {
    _buildMediaView() {
        const view = new St.BoxLayout({style_class: 'dynisle-view', visible: false});
        const artSize = Math.round(ART_SIZE * this._scale());
        this._mediaArt = new St.Bin({
            style_class: 'dynisle-art',
            width: artSize,
            height: artSize,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._mediaArtIcon = new St.Icon({
            style_class: 'dynisle-icon',
            icon_name: FALLBACK_ART_ICON,
            icon_size: 22,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
        });
        this._mediaArt.set_child(this._mediaArtIcon);

        const column = new St.BoxLayout({
            style_class: 'dynisle-text',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._mediaTitle = new St.Label({style_class: 'dynisle-title'});
        this._mediaArtist = new St.Label({style_class: 'dynisle-body'});
        this._mediaTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._mediaArtist.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        column.add_child(this._mediaTitle);
        column.add_child(this._mediaArtist);

        const controls = new St.BoxLayout({
            style_class: 'dynisle-controls',
            y_align: Clutter.ActorAlign.CENTER,
            opacity: 0,
        });
        this._mediaControls = controls;
        this._mediaButtons = [];

        const makeButton = (iconName, method) => {
            const icon = new St.Icon({icon_name: iconName, icon_size: 18});
            const button = new St.Button({
                style_class: 'dynisle-btn',
                child: icon,
                can_focus: false,
                reactive: false,
            });
            button.connect('clicked', () => this._mediaControl(method));
            controls.add_child(button);
            this._mediaButtons.push(button);
            return icon;
        };
        makeButton('media-skip-backward-symbolic', 'Previous');
        this._mediaPlayIcon = makeButton('media-playback-start-symbolic', 'PlayPause');
        makeButton('media-skip-forward-symbolic', 'Next');

        view.add_child(this._mediaArt);
        view.add_child(column);
        view.add_child(controls);
        return view;
    }

    _setControlsRevealed(on, instant = false, delay = 0) {
        const controls = this._mediaControls;
        if (!controls)
            return;

        this._controlsRevealed = on;
        this._applyButtonStates();

        controls.remove_all_transitions();
        if (instant)
            controls.opacity = on ? 255 : 0;
        else
            controls.ease({opacity: on ? 255 : 0, duration: 160, delay, mode: EASE_OUT_QUAD});
    }

    _applyButtonStates() {
        if (!this._mediaButtons)
            return;
        const caps = this._mediaCaps ?? [true, true, true];
        this._mediaButtons.forEach((button, i) => {
            button.reactive = this._controlsRevealed && caps[i];
            button.opacity = caps[i] ? 255 : 80;
        });
    }

    _startMpris() {
        const bus = Gio.DBus.session;
        this._nameWatchId = bus.signal_subscribe(
            'org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged',
            '/org/freedesktop/DBus', null, Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                const [name, oldOwner, newOwner] = params.deepUnpack();
                if (!name.startsWith(MPRIS_PREFIX))
                    return;
                if (oldOwner)
                    this._removePlayer(name);
                if (newOwner)
                    this._addPlayer(name, false);
            });

        bus.call(
            'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'ListNames', null, GLib.VariantType.new('(as)'),
            Gio.DBusCallFlags.NONE, -1, this._cancellable,
            (conn, result) => {
                try {
                    const [names] = conn.call_finish(result).deepUnpack();
                    for (const name of names) {
                        if (name.startsWith(MPRIS_PREFIX))
                            this._addPlayer(name, true);
                    }
                } catch (e) {
                    // Cancelled.
                }
            });
    }

    _stopMpris() {
        if (this._nameWatchId) {
            Gio.DBus.session.signal_unsubscribe(this._nameWatchId);
            this._nameWatchId = 0;
        }
        for (const name of [...(this._players?.keys() ?? [])])
            this._removePlayer(name, true);

        for (const file of this._artFiles?.values() ?? []) {
            try {
                file.delete(null);
            } catch (e) {
                // Gone.
            }
        }
    }

    _addPlayer(name, silent) {
        if (!this._players || this._players.has(name))
            return;

        const entry = {
            name, proxy: null, changedId: 0, checkId: 0,
            lastKey: '', lastTitleKey: '', lastStatus: '',
            snap: null, activeAt: 0, pausedAt: -Infinity, activityKey: null,
        };
        this._players.set(name, entry);

        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_AUTO_START, null,
            name, MPRIS_PATH, MPRIS_PLAYER_IFACE, this._cancellable,
            (_source, result) => {
                let proxy;
                try {
                    proxy = Gio.DBusProxy.new_for_bus_finish(result);
                } catch (e) {
                    this._players?.delete(name);
                    return;
                }
                if (!this._players || this._players.get(name) !== entry)
                    return;

                entry.proxy = proxy;
                entry.changedId = proxy.connect('g-properties-changed', () => {
                    this._scheduleMediaCheck(entry);
                });

                const snap = this._snapshot(entry);
                entry.snap = snap;
                entry.lastKey = this._keyOf(snap);
                entry.lastTitleKey = `${snap.title}|${snap.artist}|${snap.trackId}`;
                entry.lastStatus = snap.status;
                if (snap.status === 'Playing')
                    entry.activeAt = this._now();

                this._refreshActive();

                if (!silent && snap.status === 'Playing' &&
                    this._mediaEntry === entry && this._cfgBool('media-popups'))
                    this._expandMedia(this._ms('media-seconds'));

                this._reconcileMedia();
            });
    }

    _removePlayer(name, quiet = false) {
        const entry = this._players?.get(name);
        if (!entry)
            return;
        this._players.delete(name);

        if (entry.checkId) {
            GLib.Source.remove(entry.checkId);
            entry.checkId = 0;
        }
        if (entry.proxy && entry.changedId)
            entry.proxy.disconnect(entry.changedId);
        entry.proxy = null;
        this._endMediaActivity(entry);

        if (this._mediaEntry === entry)
            this._mediaEntry = null;
        if (!quiet)
            this._reconcileMedia();
    }

    _scheduleMediaCheck(entry) {
        if (entry.checkId)
            GLib.Source.remove(entry.checkId);
        entry.checkId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            entry.checkId = 0;
            this._checkMedia(entry);
            return GLib.SOURCE_REMOVE;
        });
    }

    _keyOf(snap) {
        const caps = [snap.canControl, snap.canPrev, snap.canNext, snap.canToggle].map(Number).join('');
        return `${snap.status}|${snap.title}|${snap.artist}|${snap.artUrl}|${caps}|` +
            `${snap.length}|${snap.canSeek ? 1 : 0}|${snap.trackId}`;
    }

    _snapshot(entry) {
        const proxy = entry.proxy;
        const status = String(proxy?.get_cached_property('PlaybackStatus')?.deepUnpack() ?? 'Stopped');
        const raw = proxy?.get_cached_property('Metadata')?.deepUnpack() ?? {};
        const md = {};
        for (const [key, value] of Object.entries(raw))
            md[key] = value?.deepUnpack?.() ?? value;

        const artist = Array.isArray(md['xesam:artist'])
            ? md['xesam:artist'].join(', ')
            : String(md['xesam:artist'] ?? '');

        const flag = name => {
            const value = proxy?.get_cached_property(name)?.deepUnpack();
            return value === undefined ? true : !!value;
        };

        return {
            status,
            title: String(md['xesam:title'] ?? ''),
            artist,
            artUrl: String(md['mpris:artUrl'] ?? ''),
            canControl: flag('CanControl'),
            canPrev: flag('CanGoPrevious'),
            canNext: flag('CanGoNext'),
            canToggle: flag(status === 'Playing' ? 'CanPause' : 'CanPlay'),
            // For the panel's seek bar. Length is in microseconds; 0 means unknown.
            length: Math.max(Number(md['mpris:length']) || 0, 0),
            position: Math.max(Number(proxy?.get_cached_property('Position')?.deepUnpack()) || 0, 0),
            trackId: String(md['mpris:trackid'] ?? ''),
            canSeek: !!proxy?.get_cached_property('CanSeek')?.deepUnpack(),
        };
    }

    _checkMedia(entry) {
        if (!entry.proxy || !this._players?.has(entry.name))
            return;

        const snap = this._snapshot(entry);
        const key = this._keyOf(snap);
        if (key === entry.lastKey) {
            // Position refreshes activity state without changing its rank.
            if (snap.position !== entry.snap?.position) {
                entry.snap = {...entry.snap, position: snap.position};
                this._syncMediaActivities();
            }
            return;
        }

        const titleKey = `${snap.title}|${snap.artist}|${snap.trackId}`;
        const trackChanged = titleKey !== entry.lastTitleKey;
        const previousStatus = entry.lastStatus;
        entry.lastKey = key;
        entry.lastTitleKey = titleKey;
        entry.lastStatus = snap.status;
        entry.snap = snap;

        const enteredPlaying = snap.status === 'Playing' && previousStatus !== 'Playing';
        const started = snap.status === 'Playing' && (enteredPlaying || trackChanged);
        const now = this._now();
        if (enteredPlaying)
            entry.activeAt = now;
        if (previousStatus === 'Playing' && snap.status !== 'Playing')
            entry.pausedAt = now;

        const cardWasOpen = this._popup && this._kind === 'media';
        this._refreshActive();

        if (this._mediaEntry === entry && !(cardWasOpen && !trackChanged) &&
            this._cfgBool('media-popups')) {
            if (started)
                this._expandMedia(this._ms('media-seconds'));
            else if (snap.status === 'Paused' && previousStatus === 'Playing' && this._cfgBool('media-on-pause'))
                this._expandMedia(TIMEOUT_MEDIA_PAUSED_MS);
        }

        this._reconcileMedia();
    }

    _isPlaying(entry) { return entry?.snap?.status === 'Playing'; }

    _pickActive() {
        if (!this._players)
            return null;

        const expanded = this._arbiter?.resolveView().expandedActivity;
        const expandedName = expanded?.type === 'media'
            ? expanded.attributes.playerName : null;
        const expandedEntry = expandedName ? this._players.get(expandedName) : null;
        if (expandedEntry?.snap && expandedEntry.activityKey)
            return expandedEntry;

        const held = this._mediaPopupEntry ?? this._mediaEntry;
        const keepSelected = this._mediaPopupEntry === held || this._pill?.hover;
        if (held && keepSelected && this._popup && this._kind === 'media' &&
            this._players.get(held.name) === held && held.snap && held.activityKey)
            return held;

        const attached = this._arbiter?.resolveView().slots.attached;
        const playerName = attached?.attributes.playerName;
        return playerName ? this._players.get(playerName) ?? null : null;
    }

    _refreshActive() {
        this._syncMediaActivities();
        if (this._mediaPopupEntry &&
            (this._players?.get(this._mediaPopupEntry.name) !== this._mediaPopupEntry ||
                !this._mediaPopupEntry.activityKey))
            this._mediaPopupEntry = null;
        const next = this._pickActive();
        this._mediaEntry = next;
        if (next)
            this._fillMedia(this._displayMediaSnapshot(next));
        this._syncActivitySlots();
    }

    _syncMediaActivities() {
        if (!this._arbiter || !this._players)
            return;

        const now = this._now();
        for (const entry of this._players.values()) {
            const snap = entry.snap;
            let priority;
            let recencyAt;
            let expiresAt = null;

            if (!entry.proxy || !snap) {
                this._endMediaActivity(entry);
                continue;
            }

            if (snap.status === 'Playing') {
                priority = MEDIA_PRIORITY_PLAYING;
                recencyAt = entry.activeAt || now;
            } else if (snap.status === 'Paused' && Number.isFinite(entry.pausedAt) &&
                now - entry.pausedAt < PAUSED_LINGER_MS) {
                priority = MEDIA_PRIORITY_PAUSED;
                recencyAt = entry.pausedAt;
                expiresAt = entry.pausedAt + PAUSED_LINGER_MS;
            } else {
                this._endMediaActivity(entry);
                continue;
            }

            const activityKey = [entry.lastKey, snap.position, priority, recencyAt, expiresAt].join('|');
            if (activityKey === entry.activityKey)
                continue;

            this._arbiter.upsertLive({
                id: this._mediaActivityId(entry),
                source: 'mpris',
                type: 'media',
                lane: ActivityLane.LIVE,
                priority,
                recencyAt,
                expiresAt,
                attributes: {playerName: entry.name},
                state: {
                    status: snap.status,
                    title: snap.title,
                    artist: snap.artist,
                    artUrl: snap.artUrl,
                    position: snap.position,
                    canControl: snap.canControl,
                    canPrev: snap.canPrev,
                    canNext: snap.canNext,
                    canToggle: snap.canToggle,
                    length: snap.length,
                    trackId: snap.trackId,
                    canSeek: snap.canSeek,
                },
            });
            entry.activityKey = activityKey;
        }
    }

    _updateMediaPosition(entry, position) {
        if (!entry || this._players?.get(entry.name) !== entry || !entry.snap)
            return;

        const nextPosition = Math.max(Number(position) || 0, 0);
        if (nextPosition === entry.snap.position)
            return;

        entry.snap = {...entry.snap, position: nextPosition};
        this._syncMediaActivities();
    }

    _mediaActivityId(entry) {
        return `media:${entry.name}`;
    }

    _endMediaActivity(entry) {
        if (!entry.activityKey)
            return;

        this._arbiter?.endLive(this._mediaActivityId(entry));
        entry.activityKey = null;
    }

    _displayMediaSnapshot(entry) {
        if (entry.snap.title)
            return entry.snap;

        const service = entry.name.slice(MPRIS_PREFIX.length).split('.')[0];
        const playerName = service
            ? service.replace(/[-_]+/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase())
            : 'Media player';
        return {...entry.snap, title: playerName};
    }

    _reconcileMedia() {
        if (!this._pill || !this._players)
            return;

        this._refreshActive();
        this._syncLinger();
        this._panelManager?.notifyMedia();

        const wantsCompact = this._restKind() === 'compact';
        if (this._popup || wantsCompact !== (this._kind === 'compact'))
            this._updateRest();
        else
            this._syncWave();
    }

    _syncLinger() {
        this._removeSource('_lingerId');
        const now = this._now();
        const nextExpiry = [...(this._players?.values() ?? [])]
            .filter(entry => entry.snap?.status === 'Paused' && Number.isFinite(entry.pausedAt))
            .map(entry => entry.pausedAt + PAUSED_LINGER_MS)
            .filter(expiry => expiry > now)
            .sort((a, b) => a - b)[0];
        if (nextExpiry === undefined)
            return;

        this._lingerId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, Math.max(Math.ceil(nextExpiry - now), 0) + 50, () => {
                this._lingerId = 0;
                this._reconcileMedia();
                return GLib.SOURCE_REMOVE;
            });
    }

    _fillMedia(snap) {
        this._mediaTitle.text = snap.title;
        this._mediaArtist.text = snap.artist;
        this._mediaArtist.visible = snap.artist.length > 0;
        this._mediaPlayIcon.icon_name = snap.status === 'Playing'
            ? 'media-playback-pause-symbolic'
            : 'media-playback-start-symbolic';
        this._mediaCaps = [
            snap.canControl && snap.canPrev,
            snap.canControl && snap.canToggle,
            snap.canControl && snap.canNext,
        ];
        this._applyButtonStates();
        this._loadArt(snap.artUrl);
    }

    _expandMedia(timeoutMs, entry = this._mediaEntry, fromTakeover = false) {
        if (!entry?.snap || !entry.activityKey || !this._canPopup())
            return;
        if (this._popup && this._kind !== 'media' && !fromTakeover)
            return;
        this._arbiter?.expandLive(this._mediaActivityId(entry));
        this._mediaEntry = entry;
        this._mediaPopupEntry = entry;
        this._fillMedia(this._displayMediaSnapshot(entry));
        this._present('media', timeoutMs, () => this._raisePlayer(entry));
    }

    _mediaControl(method) {
        const proxy = this._mediaEntry?.proxy;
        if (!proxy)
            return;

        const index = {Previous: 0, PlayPause: 1, Next: 2}[method];
        if (this._mediaCaps && this._mediaCaps[index] === false)
            return;

        proxy.call(method, null, Gio.DBusCallFlags.NONE, -1, this._cancellable, (p, result) => {
            try {
                p.call_finish(result);
            } catch (e) {
                // Ignore cancelled.
            }
        });

        if (this._pill && !this._pill.hover)
            this._startTimer(this._ms('media-seconds'));
    }

    _raisePlayer(entry) {
        if (!entry)
            return;
        Gio.DBus.session.call(
            entry.name, MPRIS_PATH, MPRIS_ROOT_IFACE, 'Raise',
            null, null, Gio.DBusCallFlags.NONE, -1, null, null);
    }
}
