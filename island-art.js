// Notification Island: Album art: local / remote loading, temp-file cache, display.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {ART_CACHE_LIMIT, LOG} from './island-constants.js';

/**
 * Mixin: methods are copied onto NotificationIslandExtension.prototype
 * (see applyMixins in extension.js). State lives on the extension instance.
 */
export class ArtMixin {
    _showArtPath(path) {
        if (!path || !this._mediaArt)
            return;
        const safe = path.replace(/["\\]/g, '\\$&');
        const style =
            `background-image: url("${safe}"); background-size: cover; background-position: center;`;
        this._mediaArt.set_style(style);
        this._mediaArtIcon.visible = false;
        this._compactArt?.set_style(style);
        if (this._compactArtIcon)
            this._compactArtIcon.visible = false;
    }

    _clearArt() {
        this._mediaArt?.set_style(null);
        if (this._mediaArtIcon)
            this._mediaArtIcon.visible = true;
        this._compactArt?.set_style(null);
        if (this._compactArtIcon)
            this._compactArtIcon.visible = true;
    }

    _trimArtCache() {
        while (this._artFiles && this._artFiles.size > ART_CACHE_LIMIT) {
            const [url, file] = this._artFiles.entries().next().value;
            this._artFiles.delete(url);
            if (url === this._artUrl) {
                this._artFiles.set(url, file);
                continue;
            }
            try {
                file.delete(null);
            } catch (e) {
                // Gone.
            }
        }
    }

    _loadArt(url) {
        if (url === this._artUrl)
            return;
        this._artUrl = url;
        this._clearArt();
        if (!url)
            return;

        try {
            if (url.startsWith('file://')) {
                this._showArtPath(Gio.File.new_for_uri(url).get_path());
                return;
            }
            const cached = this._artFiles.get(url);
            if (cached) {
                this._artFiles.delete(url);
                this._artFiles.set(url, cached);
                this._showArtPath(cached.get_path());
                return;
            }
            if (!/^https?:\/\//.test(url))
                return;

            const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.MD5, url, -1);
            const dest = Gio.File.new_for_path(
                GLib.build_filenamev([GLib.get_tmp_dir(), `dynamic-island-art-${hash}`]));

            Gio.File.new_for_uri(url).copy_async(
                dest, Gio.FileCopyFlags.OVERWRITE, GLib.PRIORITY_DEFAULT,
                this._cancellable, null,
                (source, result) => {
                    try {
                        source.copy_finish(result);
                    } catch (e) {
                        return;
                    }
                    if (!this._artFiles)
                        return;
                    this._artFiles.set(url, dest);
                    this._trimArtCache();
                    if (this._artUrl === url)
                        this._showArtPath(dest.get_path());
                });
        } catch (e) {
            console.warn(`${LOG} album art failed`, e);
        }
    }
}
