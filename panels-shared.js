// One UI 9.5 floating panels for GNOME Shell 50:
//   - Quick Settings and Notification Shade (top-right)
//   - Calendar Popup (top-left)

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

const { EASE_OUT_EXPO, EASE_OUT_CUBIC, EASE_IN_QUAD, EASE_OUT_QUAD } = Clutter.AnimationMode;
const MONTH_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
];

const PORTRAIT_TRANSFORM = 1;
const PROTON_INTERFACE = '/sys/class/net/proton0';

const ORIENTATIONS = [
    [0, 'Landscape'],
    [1, 'Portrait right'],
    [2, 'Landscape (flipped)'],
    [3, 'Portrait left'],
];

const DNS_AUTO_ICON = 'network-server-symbolic';
const DNS_PROVIDER_ICON = 'security-high-symbolic';
const DNS_PROVIDERS = [
    {id: 'cloudflare', name: 'Cloudflare', v4: ['1.1.1.1', '1.0.0.1'],
        v6: ['2606:4700:4700::1111', '2606:4700:4700::1001']},
    {id: 'google', name: 'Google', v4: ['8.8.8.8', '8.8.4.4'],
        v6: ['2001:4860:4860::8888', '2001:4860:4860::8844']},
    {id: 'quad9', name: 'Quad9', v4: ['9.9.9.9', '149.112.112.112'],
        v6: ['2620:fe::fe', '2620:fe::9']},
    {id: 'adguard', name: 'AdGuard', v4: ['94.140.14.14', '94.140.15.15'],
        v6: ['2a10:50c0::ad1:ff', '2a10:50c0::ad2:ff']},
];

// Press-feedback depth comes in three tiers so similar controls feel the same.
const PRESS = {ICON: 0.86, TILE: 0.96, CARD: 0.985};

// Accent colours GNOME offers (libadwaita's standard palette).
const ACCENT_COLORS = [
    {id: 'blue', name: 'Blue', hex: '#3584e4'},
    {id: 'teal', name: 'Teal', hex: '#2190a4'},
    {id: 'green', name: 'Green', hex: '#3a944a'},
    {id: 'yellow', name: 'Yellow', hex: '#c88800'},
    {id: 'orange', name: 'Orange', hex: '#ed5b00'},
    {id: 'red', name: 'Red', hex: '#e62d42'},
    {id: 'pink', name: 'Pink', hex: '#d56199'},
    {id: 'purple', name: 'Purple', hex: '#9141ac'},
    {id: 'slate', name: 'Slate', hex: '#6f8396'},
];

// Night Light colour temperature range, in kelvin (the range GNOME Settings offers).
const NIGHT_LIGHT_MIN = 1700;
const NIGHT_LIGHT_MAX = 4700;

const MINUTE_MS = 60 * 1000;
const MORNING_HOUR = 8;

// Duration choices for Do not disturb and Keep awake. `ms: 0` means until turned off.
const MODE_DURATIONS = [
    {id: '30m', title: '30 minutes', ms: 30 * MINUTE_MS},
    {id: '1h', title: '1 hour', ms: 60 * MINUTE_MS},
    {id: 'morning', title: 'Until tomorrow morning', ms: -1},
    {id: 'off', title: 'Until I turn it off', ms: 0},
];

// Epoch ms of the next 08:00 local time (today if it is still earlier than that).
function nextMorningMs() {
    const now = GLib.DateTime.new_now_local();
    let target = GLib.DateTime.new_local(
        now.get_year(), now.get_month(), now.get_day_of_month(), MORNING_HOUR, 0, 0);
    if (target.to_unix() <= now.to_unix())
        target = target.add_days(1);
    return target.to_unix() * 1000;
}

function durationToUntil(ms) {
    if (ms === 0)
        return 0;
    return ms === -1 ? nextMorningMs() : Date.now() + ms;
}

// "3:30 PM" for today, "Tue 3:30 PM" for another day. Follows the 12 / 24 hour setting.
function formatUntil(epochMs, twelveHour) {
    try {
        const dt = GLib.DateTime.new_from_unix_local(Math.floor(epochMs / 1000));
        const now = GLib.DateTime.new_now_local();
        const clock = dt.format(twelveHour ? '%-I:%M %p' : '%H:%M');
        const sameDay = dt.get_year() === now.get_year() && dt.get_day_of_year() === now.get_day_of_year();
        return sameDay ? clock : `${dt.format('%a')} ${clock}`;
    } catch (e) {
        return '';
    }
}

function formatPosition(us) {
    const total = Math.max(0, Math.floor(us / 1e6));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = n => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

const OBJECT_PATH = /^\/([A-Za-z0-9_]+(\/[A-Za-z0-9_]+)*)?$/;

const sameSet = (a, b) => a.length === b.length && a.every(x => b.includes(x));
const pickV4 = servers => servers.find(s => !s.includes(':')) ?? servers[0] ?? '';

// St CSS parses rgba() reliably (unlike hsla()).
function formatNotifTime(dt) {
    if (!dt)
        return '';
    try {
        const now = GLib.DateTime.new_now_local();
        if (dt.get_day_of_month() === now.get_day_of_month() &&
            dt.get_month() === now.get_month() &&
            dt.get_year() === now.get_year())
            return dt.format('%-I:%M %P');
        return dt.format('%b %-d');
    } catch (e) {
        return '';
    }
}

function hslaToRgba(h, s, l, a) {
    const sat = s / 100;
    const lig = l / 100;
    const c = (1 - Math.abs(2 * lig - 1)) * sat;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = lig - c / 2;
    let r = 0, g = 0, b = 0;
    if (h < 60)      [r, g, b] = [c, x, 0];
    else if (h < 120) [r, g, b] = [x, c, 0];
    else if (h < 180) [r, g, b] = [0, c, x];
    else if (h < 240) [r, g, b] = [0, x, c];
    else if (h < 300) [r, g, b] = [x, 0, c];
    else              [r, g, b] = [c, 0, x];
    return `rgba(${Math.round((r + m) * 255)}, ${Math.round((g + m) * 255)}, ${Math.round((b + m) * 255)}, ${a})`;
}

function classifyDns(manual, effective) {
    const servers = effective.length > 0 ? effective : manual;
    if (manual.length === 0)
        return {mode: 'auto', provider: null, servers};
    const v4 = manual.filter(s => !s.includes(':'));
    const provider = DNS_PROVIDERS.find(p => sameSet(p.v4, v4)) ?? null;
    return {mode: provider ? 'provider' : 'custom', provider, servers};
}

function formatRefresh(rate) {
    const r = Math.round(rate * 100) / 100;
    return Number.isInteger(r) ? `${r} Hz` : `${r.toFixed(2)} Hz`;
}

function describeDisplays([, monitors, logicalMonitors]) {
    if (logicalMonitors.length !== 1)
        return {ok: true, single: false};
    const [, , scale, transform, , members] = logicalMonitors[0];
    const monitor = monitors.find(([spec]) => spec[0] === members[0]?.[0]);
    const modes = monitor?.[1] ?? [];
    const current = modes.find(m => m[6]['is-current']);
    if (!current)
        return {ok: true, single: false};

    const sameSize = modes.filter(m => m[1] === current[1] && m[2] === current[2]);

    const sizes = new Map();
    for (const m of modes)
        sizes.set(`${m[1]}x${m[2]}`, {w: m[1], h: m[2]});
    let resolutions = [...sizes.values()].sort((a, b) => b.w * b.h - a.w * a.h);
    if (resolutions.length > 6) {
        resolutions = resolutions.slice(0, 6);
        if (!resolutions.some(r => r.w === current[1] && r.h === current[2]))
            resolutions[5] = {w: current[1], h: current[2]};
    }

    const rates = new Map();
    for (const m of sameSize)
        rates.set(Math.round(m[3] * 100), m[3]);
    let refreshes = [...rates.values()].sort((a, b) => b - a);
    if (refreshes.length > 6) {
        refreshes = refreshes.slice(0, 6);
        if (!refreshes.some(r => Math.abs(r - current[3]) < 0.005))
            refreshes[5] = current[3];
    }

    let scales = [...new Set(current[5])].sort((a, b) => a - b);
    if (scales.length > 6) {
        scales = scales.slice(0, 6);
        if (!scales.some(s => Math.abs(s - scale) < 0.001))
            scales[5] = scale;
    }

    return {
        ok: true,
        single: true,
        width: current[1],
        height: current[2],
        refresh: current[3],
        scale,
        transform,
        resolutions,
        refreshes,
        scales,
    };
}

function buildMonitorsRequest([serial, monitors, logicalMonitors, properties], change = {}) {
    if (logicalMonitors.length !== 1)
        return null;
    const [x, y, scale, transform, primary, members] = logicalMonitors[0];
    const outputs = [];
    let chosen = null;
    for (const [connector] of members) {
        const monitor = monitors.find(([spec]) => spec[0] === connector);
        const current = monitor?.[1].find(m => m[6]['is-current']);
        if (!current)
            return null;
        let mode = current;
        if (change.mode) {
            const want = change.mode;
            const target = want.refresh ?? current[3];
            const candidates = monitor[1].filter(m => m[1] === want.width && m[2] === want.height);
            if (candidates.length === 0)
                return null;
            mode = candidates.reduce(
                (best, m) => Math.abs(m[3] - target) < Math.abs(best[3] - target) ? m : best);
        }
        chosen ??= mode;
        const kept = {};
        const state = monitor[2];
        if ('is-underscanning' in state)
            kept.underscanning = ['b', state['is-underscanning']];
        for (const key of ['color-mode', 'rgb-range']) {
            if (key in state)
                kept[key] = ['u', state[key]];
        }
        outputs.push([connector, mode[0], kept]);
    }

    const supports = s => chosen[5].some(v => Math.abs(v - s) < 0.001);
    let nextScale = change.scale ?? scale;
    if (!supports(nextScale)) {
        if (change.scale !== undefined)
            return null;
        nextScale = chosen[5].reduce(
            (best, v) => Math.abs(v - scale) < Math.abs(best - scale) ? v : best, chosen[4]);
    } else if (change.scale !== undefined) {
        nextScale = chosen[5].find(v => Math.abs(v - change.scale) < 0.001);
    }

    const config = {};
    if (properties['supports-changing-layout-mode'] && 'layout-mode' in properties)
        config['layout-mode'] = ['u', properties['layout-mode']];
    return {
        serial,
        logical: [[x, y, nextScale, change.transform ?? transform, primary, outputs]],
        config,
    };
}


export {PRESS, ACCENT_COLORS, NIGHT_LIGHT_MIN, NIGHT_LIGHT_MAX, MODE_DURATIONS, OBJECT_PATH, durationToUntil, formatUntil, formatPosition, EASE_OUT_EXPO, EASE_OUT_CUBIC, EASE_IN_QUAD, EASE_OUT_QUAD, MONTH_NAMES, PORTRAIT_TRANSFORM, PROTON_INTERFACE, ORIENTATIONS, DNS_AUTO_ICON, DNS_PROVIDER_ICON, DNS_PROVIDERS, sameSet, pickV4, formatNotifTime, hslaToRgba, classifyDns, formatRefresh, describeDisplays, buildMonitorsRequest};
