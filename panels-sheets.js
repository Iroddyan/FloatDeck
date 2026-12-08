// One UI panel manager methods grouped by concern; state stays on OneUIPanelManager.
// Sheets: Sound output, Appearance (dark mode + accent colour) and Night Light.
import Clutter from 'gi://Clutter';
import St from 'gi://St';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';
import {ACCENT_COLORS, NIGHT_LIGHT_MIN, NIGHT_LIGHT_MAX, PRESS} from './panels-shared.js';

const INTERFACE_SCHEMA = 'org.gnome.desktop.interface';
const COLOR_SCHEMA = 'org.gnome.settings-daemon.plugins.color';

// Gvc hands out output ids from a shared counter; there is no list call, so existing
// devices are found by probing ids once and kept current from the add/remove signals.
const AUDIO_ID_SCAN = 1024;
const TEMPERATURE_STEP = 50;
const SCHEDULE_STEP_HOURS = 0.5;

export class SheetsMixin {
    _hasKey(schema, key) {
        try {
            return this._gsettings(schema).settings_schema.has_key(key);
        } catch (e) {
            return false;
        }
    }

    // ---- Sound output ------------------------------------------------------------

    _trackAudio(mixer) {
        this._audioMixer = mixer;
        this._audioIds = new Set();
        for (let id = 0; id <= AUDIO_ID_SCAN; id++) {
            if (mixer.lookup_output_id(id))
                this._audioIds.add(id);
        }
        this._audioSignals = [
            mixer.connect('output-added', (_c, id) => this._audioIds?.add(id)),
            mixer.connect('output-removed', (_c, id) => this._audioIds?.delete(id)),
        ];
    }

    _untrackAudio() {
        for (const id of this._audioSignals ?? []) {
            try {
                this._audioMixer?.disconnect(id);
            } catch (e) {
                // Mixer already gone.
            }
        }
        this._audioSignals = [];
        this._audioMixer = null;
        this._audioIds = null;
    }

    _outputDevices() {
        const mixer = Volume.getMixerControl();
        if (!mixer)
            return {devices: [], active: -1};
        if (!this._audioIds || this._audioMixer !== mixer)
            this._trackAudio(mixer);

        const devices = [];
        for (const id of [...this._audioIds]) {
            const device = mixer.lookup_output_id(id);
            if (!device) {
                this._audioIds.delete(id);
                continue;
            }
            devices.push({id, description: device.description ?? '', origin: device.origin ?? ''});
        }
        devices.sort((a, b) => a.id - b.id);

        const sink = mixer.get_default_sink();
        let active = -1;
        try {
            active = sink ? (mixer.lookup_device_from_stream(sink)?.get_id() ?? -1) : -1;
        } catch (e) {
            active = -1;
        }
        return {devices, active};
    }

    _outputName() {
        const {devices, active} = this._outputDevices();
        return devices.find(d => d.id === active)?.description || 'Sound output';
    }

    _buildSoundView() {
        const {panel, body} = this._buildMiniShell('Sound', ['sound']);
        const list = this._buildMiniGroup();
        body.add_child(list);

        const mixer = Volume.getMixerControl();
        const refresh = this._liveList(list, cb => cb(this._outputDevices()), data => {
            list.add_child(this._buildMiniSection('Output'));
            if (data.devices.length === 0) {
                list.add_child(this._buildMiniNote('No sound output was found.'));
                return;
            }
            for (const dev of data.devices) {
                list.add_child(this._buildMiniRow({
                    gicon: mixer?.lookup_output_id(dev.id)?.get_gicon() ?? null,
                    icon: 'audio-speakers-symbolic',
                    title: dev.description,
                    sub: dev.origin,
                    selected: dev.id === data.active,
                    onClick: () => {
                        const device = mixer?.lookup_output_id(dev.id);
                        if (device)
                            mixer.change_output(device);
                    },
                }));
            }
        }, 0);

        const ids = mixer
            ? ['output-added', 'output-removed', 'active-output-update', 'default-sink-changed']
                .map(name => mixer.connect(name, () => refresh()))
            : [];
        list.connect('destroy', () => {
            for (const id of ids) {
                try {
                    mixer.disconnect(id);
                } catch (e) {
                    // Mixer already gone.
                }
            }
        });
        return panel;
    }

    // ---- Appearance --------------------------------------------------------------

    _buildSwatchGrid(items) {
        const row = new St.BoxLayout({style_class: 'oneui-swatch-row', x_expand: true});
        for (const item of items) {
            const swatch = new St.Button({
                style_class: item.active ? 'oneui-swatch oneui-swatch-active' : 'oneui-swatch',
                style: `background-color: ${item.hex};`,
                x_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
            });
            if (item.active)
                swatch.set_child(new St.Icon({icon_name: 'object-select-symbolic', icon_size: 14}));
            swatch.connect('clicked', () => item.onClick());
            this._attachPressFeedback(swatch, PRESS.ICON);
            this._attachTooltip(swatch, item.name);
            row.add_child(swatch);
        }
        return row;
    }

    _buildAppearanceView() {
        const {panel, body} = this._buildMiniShell('Appearance', ['appearance']);
        const group = this._buildMiniGroup();
        body.add_child(group);
        const settings = this._gsettings(INTERFACE_SCHEMA);

        group.add_child(this._buildMiniSection('Style'));
        const styleHolder = new St.Bin({x_expand: true});
        const renderStyle = () => {
            const dark = this._isDarkMode();
            const choose = scheme => {
                settings.set_string('color-scheme', scheme);
                renderStyle();
            };
            styleHolder.set_child(this._buildChipGrid([
                {label: 'Light', active: !dark, onClick: () => choose('default')},
                {label: 'Dark', active: dark, onClick: () => choose('prefer-dark')},
            ], 2));
        };
        renderStyle();
        group.add_child(styleHolder);

        group.add_child(this._buildMiniSection('Accent colour'));
        if (!this._hasKey(INTERFACE_SCHEMA, 'accent-color')) {
            group.add_child(this._buildMiniNote('Accent colours need GNOME 47 or newer.'));
            return panel;
        }
        const accentHolder = new St.Bin({x_expand: true});
        const renderAccent = () => {
            const current = settings.get_string('accent-color');
            accentHolder.set_child(this._buildSwatchGrid(ACCENT_COLORS.map(color => ({
                ...color,
                active: color.id === current,
                onClick: () => {
                    settings.set_string('accent-color', color.id);
                    renderAccent();
                },
            }))));
        };
        renderAccent();
        group.add_child(accentHolder);
        return panel;
    }

    // ---- Night Light -------------------------------------------------------------

    _formatHour(hours) {
        const total = Math.round(((hours % 24) + 24) % 24 * 60);
        const h = Math.floor(total / 60) % 24;
        const m = total % 60;
        const mm = String(m).padStart(2, '0');
        if (!this._twelveHour())
            return `${String(h).padStart(2, '0')}:${mm}`;
        return `${h % 12 === 0 ? 12 : h % 12}:${mm} ${h < 12 ? 'AM' : 'PM'}`;
    }

    _buildStepperRow(title, getText, onStep) {
        const row = new St.BoxLayout({style_class: 'oneui-mini-row', x_expand: true});
        row.add_child(new St.Label({
            style_class: 'oneui-mini-row-title',
            text: title,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const value = new St.Label({
            style_class: 'oneui-mini-row-title oneui-step-value',
            text: getText(),
            y_align: Clutter.ActorAlign.CENTER,
        });
        const makeStep = (icon, direction, tip) => {
            const btn = new St.Button({
                style_class: 'oneui-step-btn',
                child: new St.Icon({icon_name: icon, icon_size: 14}),
                y_align: Clutter.ActorAlign.CENTER,
            });
            btn.connect('clicked', () => {
                onStep(direction);
                value.text = getText();
            });
            this._attachPressFeedback(btn, PRESS.ICON);
            this._attachTooltip(btn, tip);
            return btn;
        };
        row.add_child(makeStep('list-remove-symbolic', -1, 'Earlier'));
        row.add_child(value);
        row.add_child(makeStep('list-add-symbolic', 1, 'Later'));
        return row;
    }

    _buildNightLightView() {
        const {panel, body} = this._buildMiniShell('Night Light', ['display']);
        const group = this._buildMiniGroup();
        body.add_child(group);
        const settings = this._gsettings(COLOR_SCHEMA);

        group.add_child(this._buildMiniSwitchRow(
            'Night Light', 'Warms the screen colours',
            settings.get_boolean('night-light-enabled'),
            on => settings.set_boolean('night-light-enabled', on)));

        // Slider runs from cool (left) to warm (right), like GNOME Settings.
        const span = NIGHT_LIGHT_MAX - NIGHT_LIGHT_MIN;
        const toKelvin = f => {
            const raw = NIGHT_LIGHT_MAX - Math.min(Math.max(f, 0), 1) * span;
            return Math.round(raw / TEMPERATURE_STEP) * TEMPERATURE_STEP;
        };
        const start = Math.min(Math.max(
            (NIGHT_LIGHT_MAX - settings.get_uint('night-light-temperature')) / span, 0), 1);

        group.add_child(this._buildMiniSection('Colour temperature'));
        const sliderBox = new St.BoxLayout({style_class: 'oneui-mini-slider', x_expand: true});
        sliderBox.add_child(this._buildSliderTrack(
            'night-light-symbolic', 'Night Light', start,
            f => settings.set_uint('night-light-temperature', toKelvin(f)),
            {osd: false, readout: f => `${toKelvin(f)} K`}));
        group.add_child(sliderBox);

        group.add_child(this._buildMiniSection('Schedule'));
        const scheduleHolder = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        const renderSchedule = () => {
            scheduleHolder.destroy_all_children();
            const automatic = settings.get_boolean('night-light-schedule-automatic');
            const choose = auto => {
                settings.set_boolean('night-light-schedule-automatic', auto);
                renderSchedule();
            };
            scheduleHolder.add_child(this._buildChipGrid([
                {label: 'Sunset to sunrise', active: automatic, onClick: () => choose(true)},
                {label: 'Manual', active: !automatic, onClick: () => choose(false)},
            ], 2));
            if (automatic)
                return;
            for (const [title, key] of [['From', 'night-light-schedule-from'], ['To', 'night-light-schedule-to']]) {
                scheduleHolder.add_child(this._buildStepperRow(
                    title,
                    () => this._formatHour(settings.get_double(key)),
                    direction => {
                        const next = settings.get_double(key) + direction * SCHEDULE_STEP_HOURS;
                        settings.set_double(key, ((next % 24) + 24) % 24);
                    }));
            }
        };
        renderSchedule();
        group.add_child(scheduleHolder);
        return panel;
    }
}
