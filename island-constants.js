// Notification Island: shared constants and helpers.
import Clutter from 'gi://Clutter';

export const {
    EASE_OUT_BACK, EASE_OUT_EXPO, EASE_OUT_QUAD, EASE_IN_QUAD,
    EASE_IN_OUT_CUBIC, EASE_IN_OUT_QUAD,
} = Clutter.AnimationMode;

export const ART_SIZE = 44;
export const COMPACT_WIDTH = 200;
export const COMPACT_HEIGHT = 34;
export const COMPACT_ART_INSET = 6;
export const WAVE_BARS = 4;
export const WAVE_BAR_WIDTH = 3;
export const WAVE_MIN = 4;
export const WAVE_MAX = 16;
export const WAVE_PAUSED = 4;
export const WAVE_SPEEDS = [5.1, 7.3, 6.2, 8.4];
export const WAVE_STEP_MS = 210;

export const SHOW_MS = 460;
export const MORPH_MS = 300;
export const HIDE_MS = 280;
export const SWAP_DELAY_MS = 110;
export const HOVER_EXPAND_MS = 280;
export const HOVER_EXIT_GRACE_MS = 150;
export const PAUSED_LINGER_MS = 45000;
export const TIMEOUT_MEDIA_PAUSED_MS = 2500;
export const MAX_BODY_CHARS = 160;
export const FALLBACK_ART_ICON = 'audio-x-generic-symbolic';
export const ART_CACHE_LIMIT = 24;
export const IDLE_DOT_MARGIN = 14;

export const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
export const MPRIS_PATH = '/org/mpris/MediaPlayer2';
export const MPRIS_ROOT_IFACE = 'org.mpris.MediaPlayer2';
export const MPRIS_PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';

export const LOG = '[Notification Island]';

export function toPlainText(text) {
    return String(text ?? '')
        .replace(/<[^>]*>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&')
        .trim();
}

export function truncate(text, max) {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
