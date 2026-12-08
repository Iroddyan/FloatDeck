// Notification Island: Compact (now-playing) view and its animated waveform.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {EASE_OUT_QUAD, EASE_IN_OUT_QUAD, COMPACT_HEIGHT, COMPACT_ART_INSET, WAVE_BARS, WAVE_BAR_WIDTH, WAVE_MIN, WAVE_MAX, WAVE_PAUSED, WAVE_SPEEDS, WAVE_STEP_MS, FALLBACK_ART_ICON} from './island-constants.js';

/**
 * Mixin: methods are copied onto NotificationIslandExtension.prototype
 * (see applyMixins in extension.js). State lives on the extension instance.
 */
export class CompactMixin {
    _buildCompactView() {
        const view = new St.BoxLayout({style_class: 'dynisle-compact', visible: false});
        const scale = this._scale();

        const artSize = Math.round((COMPACT_HEIGHT - 2 * COMPACT_ART_INSET) * scale);
        this._compactArt = new St.Bin({
            style_class: 'dynisle-compact-art',
            width: artSize,
            height: artSize,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._compactArtIcon = new St.Icon({
            style_class: 'dynisle-icon',
            icon_name: FALLBACK_ART_ICON,
            icon_size: 12,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
        });
        this._compactArt.set_child(this._compactArtIcon);

        const spacer = new St.Widget({x_expand: true});

        this._wave = new St.BoxLayout({
            style_class: 'dynisle-wave',
            y_align: Clutter.ActorAlign.CENTER,
            height: Math.round(WAVE_MAX * scale),
        });
        this._waveBars = [];
        for (let i = 0; i < WAVE_BARS; i++) {
            const bar = new St.Widget({
                style_class: 'dynisle-wave-bar',
                width: Math.round(WAVE_BAR_WIDTH * scale),
                height: Math.round(WAVE_PAUSED * scale),
                y_align: Clutter.ActorAlign.CENTER,
                y_expand: true,
            });
            this._wave.add_child(bar);
            this._waveBars.push(bar);
        }

        view.add_child(this._compactArt);
        view.add_child(spacer);
        view.add_child(this._wave);
        return view;
    }

    _syncWave() {
        const want = this._kind === 'compact' && this._isPlaying(this._mediaEntry) &&
            this._pill?.visible;
        if (want)
            this._startWave();
        else
            this._stopWave();
    }

    _startWave() {
        if (this._waveId)
            return;
        this._waveStep();
        this._waveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WAVE_STEP_MS, () => {
            this._waveStep();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopWave() {
        if (!this._waveId)
            return;
        this._removeSource('_waveId');
        this._restWave(true);
    }

    _restWave(animate) {
        const height = Math.round(WAVE_PAUSED * this._scale());
        for (const bar of this._waveBars ?? []) {
            bar.remove_all_transitions();
            if (animate)
                bar.ease({height, duration: 260, mode: EASE_OUT_QUAD});
            else
                bar.height = height;
        }
    }

    _waveStep() {
        if (!this._waveBars)
            return;
        const scale = this._scale();
        const t = GLib.get_monotonic_time() / 1e6;
        this._waveBars.forEach((bar, i) => {
            const wobble = 0.5 + 0.5 * Math.sin(t * WAVE_SPEEDS[i % WAVE_SPEEDS.length] + i * 1.7);
            const level = Math.min(wobble * (0.65 + 0.35 * Math.random()) + 0.12, 1);
            const height = Math.round((WAVE_MIN + (WAVE_MAX - WAVE_MIN) * level) * scale);
            bar.ease({height, duration: WAVE_STEP_MS, mode: EASE_IN_OUT_QUAD});
        });
    }
}
