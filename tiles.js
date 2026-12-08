// Quick Settings tile registry shared by the shell extension and the prefs window.
// Keep this file free of Shell / GTK imports: both processes load it.

export const TILES = [
    {id: 'dark', label: 'Dark mode', icon: 'weather-clear-night-symbolic'},
    {id: 'nightlight', label: 'Night Light', icon: 'night-light-symbolic'},
    {id: 'dnd', label: 'Do not disturb', icon: 'notifications-disabled-symbolic'},
    {id: 'awake', label: 'Keep awake', icon: 'changes-prevent-symbolic'},
    {id: 'orientation', label: 'Orientation', icon: 'object-rotate-left-symbolic'},
    {id: 'vpn', label: 'VPN', icon: 'network-vpn-symbolic'},
    {id: 'screenshot', label: 'Screenshot', icon: 'camera-photo-symbolic'},
    {id: 'record', label: 'Screen record', icon: 'media-record-symbolic'},
];

export const TILE_IDS = TILES.map(t => t.id);
export const DEFAULT_COMPACT_TILES = ['dnd', 'awake'];

// Resolves the three stored lists into what each view should show.
// Unknown ids are dropped, and tiles added by a newer version are appended.
export function resolveTiles(order, hidden, compact) {
    const known = new Set(TILE_IDS);
    const seen = new Set();
    const full = [];
    for (const id of [...order, ...TILE_IDS]) {
        if (known.has(id) && !seen.has(id)) {
            seen.add(id);
            full.push(id);
        }
    }
    const hide = new Set(hidden);
    const shown = full.filter(id => !hide.has(id));
    const small = new Set(compact);
    return {
        order: full,
        full: shown,
        compact: shown.filter(id => small.has(id)),
    };
}
