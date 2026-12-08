// Notification Island: Pill shell: build, input handling, geometry/scaling/radius, show / morph / collapse animations.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {EASE_OUT_QUAD, EASE_OUT_EXPO, EASE_IN_QUAD, EASE_IN_OUT_CUBIC, ART_SIZE, COMPACT_WIDTH, COMPACT_HEIGHT, COMPACT_ART_INSET, WAVE_BAR_WIDTH, WAVE_MAX, SHOW_MS, MORPH_MS, HIDE_MS, SWAP_DELAY_MS, HOVER_EXPAND_MS, HOVER_EXIT_GRACE_MS, LOG} from './island-constants.js';

/**
 * Mixin: methods are copied onto NotificationIslandExtension.prototype
 * (see applyMixins in extension.js). State lives on the extension instance.
 */
export class PillMixin {
    _applyTopMargin() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (monitor && this._pill) {
            this._pill.y = monitor.y + Math.round(this._cfgInt('top-margin') * this._scale());
            this._syncActivitySlots();
        }
    }

    _repositionOpenPopup() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || !this._pill || !this._popup)
            return;
        const scale = this._scale();
        this._pill.set({
            x: Math.round(monitor.x + (monitor.width - this._pill.width) / 2),
            y: monitor.y + Math.round(this._cfgInt('top-margin') * scale),
        });
        this._syncActivitySlots();
    }

    _rescale() {
        if (!this._pill)
            return;
        const scale = this._scale();

        if (this._wave) {
            this._wave.height = Math.round(WAVE_MAX * scale);
            for (const bar of this._waveBars ?? [])
                bar.width = Math.round(WAVE_BAR_WIDTH * scale);
            if (!this._waveId)
                this._restWave(false);
        }

        const artSize = Math.round(ART_SIZE * scale);
        this._mediaArt?.set_size(artSize, artSize);

        if (this._osdTrack && this._osdFill)
            this._syncOsdFill();

        this._radius = -1;
        this._updateRadius(true);
        this._applyTopMargin();
        this._layoutIdleView();
        this._updateRest(true);
        this._syncActivitySlots();
    }

    _capsule() {
        const scale = this._scale();
        return [
            Math.round(this._cfgInt('capsule-width') * scale),
            Math.round(this._cfgInt('capsule-height') * scale),
        ];
    }

    _buildPill() {
        this._pill = new St.Widget({
            style_class: 'dynisle-pill',
            reactive: true,
            track_hover: true,
            clip_to_allocation: true,
            visible: false,
        });

        this._views = {
            compact: this._buildCompactView(),
            notif: this._buildNotifView(),
            media: this._buildMediaView(),
            osd: this._buildOsdView(),
        };
        for (const view of Object.values(this._views))
            this._pill.add_child(view);

        this._idleView = this._buildIdleView();
        this._pill.add_child(this._idleView);
        for (const actor of [...Object.values(this._views), this._idleView])
            actor.set_pivot_point(0.5, 0.5);

        this._pill.connect('notify::height', () => this._updateRadius(false));
        for (const property of ['x', 'y', 'width', 'height'])
            this._pill.connect(`notify::${property}`, () => this._syncActivitySlots());
        this._refreshStyle();
        this._pill.connect('notify::hover', () => this._onHover());
        this._pill.connect('scroll-event', (_actor, event) =>
            this._scrollActivitySlots(event));

        this._pill.connect('button-press-event', (_actor, event) => {
            if (this._hitMediaControls(event))
                return Clutter.EVENT_PROPAGATE;

            if (event.get_button() === Clutter.BUTTON_MIDDLE) {
                if (this._popup) {
                    this._hoverArmed = false;
                    this._advance();
                }
                this._toggleDateMenu();
                return Clutter.EVENT_STOP;
            }

            const primary = event.get_button() === Clutter.BUTTON_PRIMARY;
            const secondary = event.get_button() === Clutter.BUTTON_SECONDARY;

            if (this._kind === null) {
                if (primary)
                    this._toggleDateMenu();
                return Clutter.EVENT_STOP;
            }

            if (this._kind === 'compact') {
                if (primary)
                    this._runActivate();
                else if (secondary)
                    this._expandMedia(this._ms('media-seconds'));
                return Clutter.EVENT_STOP;
            }

            if (primary)
                this._runActivate();
            this._hoverArmed = false;
            this._advance();
            return Clutter.EVENT_STOP;
        });

        Main.layoutManager.addTopChrome(this._pill);
        this._buildActivityBubbles();
    }

    _buildActivityBubbles() {
        this._activityBubbles = {};
        this._activityBubbleIcons = {};

        for (const side of ['left', 'right']) {
            const icon = new St.Icon({
                icon_name: 'audio-x-generic-symbolic',
                icon_size: Math.round(18 * this._scale()),
                style_class: 'dynisle-icon',
            });
            const bubble = new St.Button({
                style_class: 'dynisle-slot-bubble',
                width: Math.round(34 * this._scale()),
                height: Math.round(34 * this._scale()),
                child: icon,
                can_focus: false,
                reactive: true,
                track_hover: true,
                visible: false,
            });
            bubble.connect('notify::hover', () => this._onActivityBubbleHover(bubble));
            bubble.connect('clicked', () => {
                const entry = bubble._activityEntry;
                if (entry)
                    this._raisePlayer(entry);
                else
                    bubble._activityRecord?.actions?.activate?.();
            });
            bubble.set_pivot_point(0.5, 0.5);
            bubble.connect('scroll-event', (_actor, event) =>
                this._scrollActivitySlots(event));

            Main.layoutManager.addTopChrome(bubble);
            this._activityBubbles[side] = bubble;
            this._activityBubbleIcons[side] = icon;
        }

        this._syncActivitySlots();
    }

    _syncActivitySlots() {
        if (!this._activityBubbles)
            return;

        const view = this._arbiter?.resolveView();
        const monitor = Main.layoutManager.primaryMonitor;
        const pill = this._pill;
        const show = Boolean(view && monitor && pill?.visible &&
            this._kind === 'compact' && !this._popup && view.mode === 'live');
        const scale = this._scale();
        const bubbleSize = Math.round(34 * scale);
        const gap = Math.round(8 * scale);
        const slots = {
            left: view?.slots.detachedLeft ?? null,
            right: view?.slots.detachedRight ?? null,
        };

        for (const [side, bubble] of Object.entries(this._activityBubbles)) {
            const activity = slots[side];
            const playerName = activity?.attributes?.playerName;
            const entry = playerName ? this._players?.get(playerName) ?? null : null;
            const visible = Boolean(show && activity);
            const wasTargetVisible = Boolean(bubble._slotVisibleTarget);

            bubble._activityRecord = activity;
            bubble._activityEntry = entry;
            bubble._slotVisibleTarget = visible;
            bubble.reactive = visible;

            bubble.set_size(bubbleSize, bubbleSize);
            const left = side === 'left';
            const rawX = left
                ? pill.x - bubbleSize - gap
                : pill.x + pill.width + gap;
            const maxX = monitor.x + monitor.width - bubbleSize;
            const x = Math.max(monitor.x, Math.min(rawX, maxX));
            const y = Math.round(pill.y + (pill.height - bubbleSize) / 2);
            bubble.set_position(x, y);

            if (visible) {
                const icon = this._activityBubbleIcons[side];
                const state = activity.state ?? {};
                const typeIcon = {
                    media: 'audio-x-generic-symbolic',
                    drive: 'drive-harddisk-symbolic',
                    connection: 'network-wired-symbolic',
                }[activity.type] ?? 'audio-x-generic-symbolic';
                icon.icon_name = state.iconName ?? activity.attributes.iconName ?? (state.status === 'Playing'
                    ? 'media-playback-pause-symbolic'
                    : state.status === 'Paused'
                        ? 'media-playback-start-symbolic'
                        : typeIcon);
                icon.icon_size = Math.round(18 * scale);
                const label = state.title ?? activity.attributes.label ??
                    (playerName && entry ? this._displayMediaSnapshot(entry).title : activity.type);
                if (typeof bubble.set_accessible_name === 'function')
                    bubble.set_accessible_name(label);

                if (!wasTargetVisible || !bubble.visible) {
                    bubble.remove_all_transitions();
                    bubble.set({visible: true, opacity: 0, translation_x: left ? 24 : -24,
                        scale_x: 0.7, scale_y: 0.7});
                    bubble.ease({opacity: 255, translation_x: 0, scale_x: 1, scale_y: 1,
                        duration: 280, mode: Clutter.AnimationMode.EASE_OUT_BACK});
                }
            } else if (wasTargetVisible && bubble.visible) {
                bubble.remove_all_transitions();
                bubble.ease({opacity: 0, translation_x: left ? 24 : -24,
                    scale_x: 0.7, scale_y: 0.7, duration: 200,
                    mode: EASE_OUT_QUAD, onComplete: () => {
                        if (!bubble._slotVisibleTarget)
                            bubble.hide();
                    }});
            } else if (!bubble.visible) {
                bubble.remove_all_transitions();
                bubble.set({opacity: 0, translation_x: 0, scale_x: 1, scale_y: 1});
            }
        }
    }

    _onActivityBubbleHover(bubble) {
        this._removeSource('_activityHoverExpandId');
        if (!bubble.hover || !bubble._activityEntry)
            return;

        const entry = bubble._activityEntry;
        this._activityHoverExpandId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, HOVER_EXPAND_MS, () => {
                this._activityHoverExpandId = 0;
                if (bubble.hover && bubble._activityEntry === entry &&
                    this._kind === 'compact')
                    this._expandMedia(this._ms('media-seconds'), entry);
                return GLib.SOURCE_REMOVE;
            });
    }

    _scrollActivitySlots(event) {
        if (!this._arbiter || this._kind !== 'compact' || this._popup)
            return Clutter.EVENT_PROPAGATE;

        const view = this._arbiter.resolveView();
        if (view.overflowCount < 1) {
            this._activityScrollRemainder = 0;
            return Clutter.EVENT_PROPAGATE;
        }

        let direction = event.get_scroll_direction();
        let steps = 0;
        if (direction === Clutter.ScrollDirection.SMOOTH) {
            const deltaResult = event.get_scroll_delta();
            const dx = deltaResult.length >= 3 ? deltaResult[1] : deltaResult[0];
            const dy = deltaResult.length >= 3 ? deltaResult[2] : deltaResult[1];
            const delta = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
            this._activityScrollRemainder = (this._activityScrollRemainder ?? 0) + delta;
            steps = Math.trunc(this._activityScrollRemainder / 40);
            this._activityScrollRemainder %= 40;
            if (!steps)
                return Clutter.EVENT_STOP;
        } else {
            this._activityScrollRemainder = 0;
            steps = direction === Clutter.ScrollDirection.DOWN ? 1
                : direction === Clutter.ScrollDirection.UP ? -1 : 0;
        }

        if (!steps)
            return Clutter.EVENT_PROPAGATE;

        let changed = false;
        for (let i = 0; i < Math.abs(steps); i++)
            changed = this._arbiter.scrollLive(Math.sign(steps)) || changed;
        if (changed) {
            this._refreshActive();
            this._updateRest();
        }
        return Clutter.EVENT_STOP;
    }

    _runActivate() {
        try {
            this._onActivate?.();
        } catch (e) {
            console.error(`${LOG} click action failed`, e);
        }
    }

    _onHover() {
        const pill = this._pill;
        if (!pill)
            return;

        if (pill.hover) {
            this._removeSource('_hoverExitId');
            if (this._popup) {
                this._pauseTimer();
            } else if (this._kind === 'compact' && this._hoverArmed && !this._hoverExpandId) {
                this._hoverExpandId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOVER_EXPAND_MS, () => {
                    this._hoverExpandId = 0;
                    if (this._pill?.hover && this._kind === 'compact')
                        this._expandMedia(this._ms('media-seconds'));
                    return GLib.SOURCE_REMOVE;
                });
            }
        } else {
            this._hoverArmed = true;
            this._removeSource('_hoverExpandId');
            if (this._popup) {
                this._removeSource('_hoverExitId');
                this._hoverExitId = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT, HOVER_EXIT_GRACE_MS, () => {
                        this._hoverExitId = 0;
                        if (!this._pill?.hover && this._popup)
                            this._resumeTimer();
                        return GLib.SOURCE_REMOVE;
                    });
            }
        }
    }

    _hitMediaControls(event) {
        if (this._kind !== 'media' || !this._controlsRevealed || !this._mediaControls)
            return false;

        try {
            if (this._isOnButton(event.get_source()))
                return true;
        } catch (e) {
            // Fall through.
        }

        try {
            const [x, y] = event.get_coords();
            const [ok, lx, ly] = this._mediaControls.transform_stage_point(x, y);
            return ok && lx >= 0 && ly >= 0 &&
                lx <= this._mediaControls.width && ly <= this._mediaControls.height;
        } catch (e) {
            return false;
        }
    }

    _isOnButton(actor) {
        for (let a = actor; a && a !== this._pill; a = a.get_parent()) {
            if (a instanceof St.Button)
                return true;
        }
        return false;
    }

    _toggleDateMenu() {
        if (this._settings?.get_boolean('topbar-oneui-panels'))
            this._panelManager?.toggle('notifications', this._pill);
        else
            Main.panel.statusArea.dateMenu?.menu?.toggle();
    }

    _radiusForHeight(h, scale) {
        const pillRadius = h / 2;
        const maxCardRadius = Math.round(28 * scale);
        if (pillRadius <= maxCardRadius)
            return Math.round(pillRadius);
        const extra = Math.min((h - Math.round(54 * scale)) / Math.round(60 * scale), 1);
        return Math.round(pillRadius - (pillRadius - maxCardRadius) * extra);
    }

    _updateRadius(force = false) {
        if (!this._pill)
            return;
        const h = this._pill.height;
        if (!(h > 0))
            return;
        const scale = this._scale();
        const customRadius = this._cfgInt('corner-radius');
        const radius = customRadius > 0
            ? Math.round(customRadius * scale)
            : this._radiusForHeight(h, scale);
        if (!force && Math.abs(radius - this._radius) < 2)
            return;
        if (radius === this._radius)
            return;
        this._radius = radius;
        this._refreshStyle();
    }

    _refreshStyle() {
        if (!this._pill)
            return;
        const scale = this._scale();
        const radius = this._radius >= 0 ? this._radius : Math.round(18 * scale);
        let css = `border-radius: ${(radius / scale).toFixed(1)}px;`;

        const font = this._settings.get_string('font-family').replace(/["\\;{}]/g, '').trim();
        if (font)
            css += ` font-family: "${font}";`;

        this._pill.set_style(css);
    }

    _scale() {
        return St.ThemeContext.get_for_stage(global.stage).scale_factor;
    }

    _measure(kind) {
        const view = this._views[kind];
        const scale = this._scale();

        if (kind === 'osd') {
            const [, capH] = this._capsule();
            const width = Math.round(this._cfgInt('osd-width') * scale);
            const height = this._idleWanted() ? capH : Math.round(COMPACT_HEIGHT * scale);
            view.set_size(width, height);
            return [width, height];
        }

        if (kind === 'compact') {
            const [capW, capH] = this._capsule();
            const idle = this._idleWanted();
            const width = Math.max(Math.round(COMPACT_WIDTH * scale), idle ? capW : 0);
            const height = idle ? capH : Math.round(COMPACT_HEIGHT * scale);
            const art = Math.max(height - 2 * Math.round(COMPACT_ART_INSET * scale), 8);
            this._compactArt.set_size(art, art);
            view.set_size(width, height);
            return [width, height];
        }

        const configuredWidth = kind === 'notif' && this._presentationShape === 'wide'
            ? 280 : this._cfgInt(`${kind}-width`);
        const width = Math.round(configuredWidth * scale);
        view.set_width(width);
        view.ensure_style?.();
        const [, height] = view.get_preferred_height(width);
        const minHeight = kind === 'notif'
            ? Math.round((this._presentationShape === 'wide' ? 44 : 84) * scale)
            : 0;
        const maxHeight = kind === 'notif' ? Math.round(160 * scale) : Infinity;
        const measuredHeight = Math.max(minHeight, Math.min(Math.ceil(height), maxHeight));
        view.set_size(width, measuredHeight);
        return [width, measuredHeight];
    }

    _present(kind, timeoutMs, onActivate = null, flash = true) {
        const pill = this._pill;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!pill || !monitor)
            return;

        const view = this._views[kind];
        const scale = this._scale();
        const [w, h] = this._measure(kind);
        const [capW, capH] = this._capsule();
        const mode = this._expandMode();
        const centerX = monitor.x + monitor.width / 2;
        const y = monitor.y + Math.round(this._cfgInt('top-margin') * scale);
        const targetX = Math.round(centerX - w / 2);
        const wasVisible = pill.visible;
        const previousKind = this._kind;
        const kindChanged = this._kind !== kind;

        this._removeSource('_viewSwapId');
        pill.remove_all_transitions();
        for (const existing of Object.values(this._views))
            existing.remove_all_transitions();

        this._kind = kind;
        this._popup = kind !== 'compact';
        if (kind !== 'compact')
            this._activityScrollRemainder = 0;
        if (kind !== 'media')
            this._mediaPopupEntry = null;
        this._current = null;
        this._onActivate = onActivate;
        this._clearTimer();
        this._removeSource('_hoverExpandId');
        this._hideIdleView(!wasVisible);

        if (!wasVisible) {
            this._hoverArmed = true;
            pill.remove_all_transitions();
            for (const v of Object.values(this._views)) {
                v.remove_all_transitions();
                v.hide();
            }

            pill.set({
                visible: true,
                opacity: 0,
                x: Math.round(centerX - capW / 2),
                y,
                width: capW,
                height: kind === 'compact' ? h : capH,
            });
            view.set({
                visible: true,
                opacity: 0,
                scale_x: 1,
                scale_y: 1,
                x: Math.round((capW - w) / 2),
                y: 0,
            });

            pill.ease({opacity: 255, duration: 120, mode: EASE_OUT_QUAD});
            pill.ease({
                x: targetX,
                width: w,
                height: h,
                duration: SHOW_MS,
                mode,
                onComplete: () => this._updateRadius(true),
            });
            view.ease({x: 0, duration: SHOW_MS, mode});
            view.ease({opacity: 255, duration: 180, delay: 110, mode: EASE_OUT_QUAD});
        } else {
            pill.set({y});
            pill.ease({opacity: 255, duration: 100, mode: EASE_OUT_QUAD});

            if (kindChanged) {
                const outgoingViews = Object.values(this._views)
                    .filter(other => other !== view && other.visible);
                let outgoing = previousKind ? this._views[previousKind] : null;
                if (!outgoing?.visible || outgoing === view) {
                    outgoing = outgoingViews.slice().sort((a, b) => b.opacity - a.opacity)[0] ?? null;
                }

                for (const other of outgoingViews) {
                    other.ease({
                        opacity: 0,
                        scale_x: 0.96,
                        scale_y: 0.96,
                        duration: 90,
                        mode: EASE_OUT_QUAD,
                        onComplete: () => {
                            if (this._views && this._views[this._kind] !== other)
                                other.hide();
                        },
                    });
                }

                view.set_size(w, h);
                view.set({
                    visible: true,
                    opacity: 0,
                    scale_x: 0.94,
                    scale_y: 0.94,
                    x: Math.round((pill.width - w) / 2),
                    y: 0,
                });
                const growing = w * h >= pill.width * pill.height;
                const morphMode = growing ? this._expandMode() : EASE_OUT_EXPO;
                for (const other of Object.values(this._views)) {
                    if (other === view || other !== outgoing)
                        continue;
                    other.ease({x: Math.round((w - other.width) / 2),
                        duration: MORPH_MS, mode: morphMode});
                }
                view.ease({x: 0, duration: MORPH_MS, mode: morphMode});
                this._viewSwapId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SWAP_DELAY_MS, () => {
                    this._viewSwapId = 0;
                    if (this._kind !== kind || !view.visible)
                        return GLib.SOURCE_REMOVE;
                    view.ease({opacity: 255, scale_x: 1, scale_y: 1,
                        duration: 170, mode: EASE_OUT_QUAD});
                    return GLib.SOURCE_REMOVE;
                });
                pill.ease({
                    x: targetX,
                    width: w,
                    height: h,
                    duration: MORPH_MS,
                    mode: morphMode,
                    onComplete: () => this._updateRadius(true),
                });
            } else if (flash) {
                view.set({visible: true, opacity: 150, scale_x: 1, scale_y: 1});
                view.ease({opacity: 255, duration: 180, mode: EASE_OUT_QUAD});
            } else {
                view.set({visible: true, scale_x: 1, scale_y: 1});
                view.ease({opacity: 255, duration: 100, mode: EASE_OUT_QUAD});
            }

            if (!kindChanged) {
                const growing = w * h >= pill.width * pill.height;
                const morphMode = growing ? this._expandMode() : EASE_OUT_EXPO;
                view.ease({x: 0, duration: MORPH_MS, mode: morphMode});
                pill.ease({
                    x: targetX,
                    width: w,
                    height: h,
                    duration: MORPH_MS,
                    mode: morphMode,
                    onComplete: () => this._updateRadius(true),
                });
            }
        }

        this._setControlsRevealed(kind === 'media', false, kind === 'media' ? 140 : 0);
        this._syncWave();
        this._syncActivitySlots();

        if (timeoutMs > 0) {
            this._startTimer(timeoutMs);
            if (wasVisible && pill.hover)
                this._pauseTimer();
        }
    }

    _collapseToIdle() {
        const pill = this._pill;
        const monitor = Main.layoutManager.primaryMonitor;
        if (this._kind === null || !pill || !monitor)
            return;

        this._clearTimer();
        this._removeSource('_viewSwapId');
        this._arbiter?.collapseExpanded();
        this._removeSource('_hoverExpandId');
        this._removeSource('_hoverExitId');
        const view = this._views[this._kind];
        this._kind = null;
        this._popup = false;
        this._mediaPopupEntry = null;
        this._current = null;
        this._onActivate = null;
        this._setControlsRevealed(false);
        this._syncWave();
        this._syncActivitySlots();

        const [capW, capH] = this._capsule();
        const capX = Math.round(monitor.x + (monitor.width - capW) / 2);
        const resting = this._idleWanted();

        if (resting)
            this._showIdleView(Math.round(HIDE_MS * 0.55), true);
        else
            this._hideIdleView(true);

        const finish = () => {
            if (this._kind !== null || !this._pill)
                return;
            this._updateRadius(true);
            this._hideViews();
            if (!this._idleWanted())
                this._pill.hide();
        };

        if (view) {
            view.ease({opacity: 0, duration: 110, mode: EASE_OUT_QUAD});
            view.ease({
                x: Math.round((capW - view.width) / 2),
                duration: HIDE_MS,
                mode: EASE_IN_OUT_CUBIC,
            });
        }

        if (resting) {
            pill.ease({opacity: 255, duration: 100, mode: EASE_OUT_QUAD});
            pill.ease({
                x: capX,
                width: capW,
                height: capH,
                duration: HIDE_MS,
                mode: EASE_IN_OUT_CUBIC,
                onComplete: finish,
            });
        } else {
            pill.ease({x: capX, width: capW, height: capH, duration: HIDE_MS, mode: EASE_IN_OUT_CUBIC});
            pill.ease({
                opacity: 0,
                duration: 120,
                delay: HIDE_MS - 80,
                mode: EASE_IN_QUAD,
                onComplete: finish,
            });
        }
    }

    _hideViews() {
        for (const v of Object.values(this._views ?? {}))
            v.hide();
    }

    _hideAll() {
        this._removeSource('_viewSwapId');
        this._removeSource('_hoverExitId');
        this._pill?.hide();
        this._hideViews();
        this._hideIdleView(true);
        this._syncActivitySlots();
    }
}
