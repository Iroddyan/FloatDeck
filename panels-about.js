// One UI panel manager methods grouped by concern; state stays on OneUIPanelManager.
// The About PC sheet: user, system, hardware, storage and software details.
import AccountsService from 'gi://AccountsService';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as UserWidget from 'resource:///org/gnome/shell/ui/userWidget.js';
import {PACKAGE_VERSION} from 'resource:///org/gnome/shell/misc/config.js';
import {
    formatBytes, formatGiB, parseCpuinfo, cleanRenderer, parseLspci,
    parseDmidecodeMemory, describeMemory, summariseStorage, buildReport,
} from './about-info.js';

const AVATAR_SIZE = 48;
const LSBLK_COLUMNS = 'NAME,KNAME,TYPE,SIZE,MODEL,FSTYPE,LABEL';
const RENDERER_HELPERS = [
    '/usr/libexec/gnome-control-center-print-renderer',
    '/usr/lib/gnome-control-center-print-renderer',
    '/usr/lib64/gnome-control-center-print-renderer',
];

export class AboutMixin {
    _readText(path) {
        try {
            const [ok, bytes] = GLib.file_get_contents(path);
            return ok ? new TextDecoder().decode(bytes) : '';
        } catch (e) {
            return '';
        }
    }

    // Runs a command without blocking the shell; callback(ok, stdout).
    _captureCommand(argv, cancellable, callback) {
        let proc;
        try {
            proc = Gio.Subprocess.new(
                argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            callback(false, '');
            return;
        }
        proc.communicate_utf8_async(null, cancellable, (p, res) => {
            try {
                const [, stdout] = p.communicate_utf8_finish(res);
                callback(p.get_successful(), stdout ?? '');
            } catch (e) {
                callback(false, '');
            }
        });
    }

    // Used / total of a mounted filesystem. Async, so a stale network mount cannot hang the shell.
    _filesystemUsage(path, cancellable, callback) {
        Gio.File.new_for_path(path).query_filesystem_info_async(
            'filesystem::size,filesystem::used', GLib.PRIORITY_DEFAULT, cancellable,
            (file, res) => {
                try {
                    const info = file.query_filesystem_info_finish(res);
                    callback({
                        size: Number(info.get_attribute_uint64('filesystem::size')),
                        used: Number(info.get_attribute_uint64('filesystem::used')),
                    });
                } catch (e) {
                    callback(null);
                }
            });
    }

    // One compact line: what it is on the left, the value next to it. The value can change later.
    _buildAboutRow(label, value = '…') {
        const row = new St.BoxLayout({style_class: 'oneui-about-line', x_expand: true});
        const labelLabel = new St.Label({
            style_class: 'oneui-about-label',
            text: label,
            y_align: Clutter.ActorAlign.START,
        });
        labelLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const valueLabel = new St.Label({
            style_class: 'oneui-about-value',
            text: value,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        valueLabel.clutter_text.line_wrap = true;
        valueLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        row.add_child(labelLabel);
        row.add_child(valueLabel);
        return {
            actor: row,
            set: (v, l = null) => {
                valueLabel.text = v;
                if (l !== null)
                    labelLabel.text = l;
            },
        };
    }

    _buildAboutProfile(cancellable) {
        const username = GLib.get_user_name();
        let realName = GLib.get_real_name();
        if (!realName || realName === 'Unknown')
            realName = username;

        const card = new St.BoxLayout({style_class: 'oneui-about-profile', x_expand: true});
        const user = AccountsService.UserManager.get_default().get_user(username);
        const avatar = new UserWidget.Avatar(user, {
            styleClass: 'oneui-about-avatar',
            iconSize: AVATAR_SIZE,
        });
        avatar.y_align = Clutter.ActorAlign.CENTER;
        card.add_child(avatar);

        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const nameLabel = new St.Label({style_class: 'oneui-about-name', text: realName});
        text.add_child(nameLabel);
        text.add_child(new St.Label({style_class: 'oneui-mini-row-sub', text: `@${username}`}));
        card.add_child(text);

        // The account service loads the picture and full name a moment after startup.
        const loaded = user.connect('notify::is-loaded', () => {
            avatar.update();
            const name = user.get_real_name();
            if (name)
                nameLabel.text = name;
        });
        const changed = user.connect('changed', () => avatar.update());
        card.connect('destroy', () => {
            user.disconnect(loaded);
            user.disconnect(changed);
        });
        if (user.is_loaded) {
            avatar.update();
            nameLabel.text = user.get_real_name() || realName;
        }
        return {card, username, realName};
    }

    // Essentials only, so the whole sheet fits without scrolling.
    _buildAboutView() {
        const {panel, body} = this._buildMiniShell('About PC', ['system', 'about']);
        const cancellable = new Gio.Cancellable();
        panel.connect('destroy', () => cancellable.cancel());

        // Also feeds the copyable report, which keeps the software details that are not shown.
        const info = {
            os: GLib.get_os_info('PRETTY_NAME') ?? '',
            model: [this._readDmi('sys_vendor'), this._readDmi('product_name')].filter(Boolean).join(' '),
            firmware: this._readDmi('bios_version'),
            gnome: PACKAGE_VERSION,
            kernel: '',
            osType: '',
            cpu: '',
            gpu: '',
            memory: '',
            disk: '',
            windowing: {wayland: 'Wayland', x11: 'X11'}[GLib.getenv('XDG_SESSION_TYPE')] ?? 'Unknown',
        };
        const osRelease = this._readText('/proc/sys/kernel/osrelease').trim();
        info.kernel = osRelease ? `Linux ${osRelease}` : '';

        body.add_child(this._buildAboutProfile(cancellable).card);

        const group = this._buildMiniGroup();
        body.add_child(group);
        const add = (label, value) => {
            const row = this._buildAboutRow(label, value);
            group.add_child(row.actor);
            return row;
        };

        add('OS', info.os || 'Unknown');
        add('Model', info.model || 'Unknown');
        const cpuInfo = parseCpuinfo(this._readText('/proc/cpuinfo'));
        info.cpu = cpuInfo.name
            ? `${cpuInfo.name}${cpuInfo.threads ? ` × ${cpuInfo.threads}` : ''}`
            : 'Unknown';
        add('CPU', info.cpu);
        const gpuRow = add('GPU', '…');

        const memKib = Number(/^MemTotal:\s*(\d+)/m.exec(this._readText('/proc/meminfo'))?.[1]) || 0;
        info.memory = formatGiB(memKib);
        const memRow = add('Memory', info.memory);
        const memoryHolder = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        group.add_child(memoryHolder);
        this._loadMemoryDetails(memoryHolder, memRow, memKib, info, cancellable);

        const storageHolder = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        group.add_child(storageHolder);
        storageHolder.add_child(this._buildAboutRow('Storage', 'Reading drives…').actor);

        const copy = new St.Button({
            style_class: 'oneui-footer-pill oneui-about-copy',
            label: 'Copy system details',
            x_expand: true,
        });
        let copyTimer = 0;
        copy.connect('clicked', () => {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, buildReport(info));
            copy.label = 'Copied to clipboard';
            if (copyTimer)
                GLib.source_remove(copyTimer);
            copyTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1800, () => {
                copyTimer = 0;
                copy.label = 'Copy system details';
                return GLib.SOURCE_REMOVE;
            });
        });
        copy.connect('destroy', () => {
            if (copyTimer)
                GLib.source_remove(copyTimer);
            copyTimer = 0;
        });
        this._attachPressFeedback(copy, 0.96);
        body.add_child(copy);

        this._captureCommand(['uname', '-m'], cancellable, (ok, out) => {
            if (cancellable.is_cancelled())
                return;
            const arch = out.trim();
            info.osType = /64/.test(arch) ? '64-bit' : (arch ? '32-bit' : '');
        });

        this._loadGraphics(cancellable, (name, adapterCount) => {
            info.gpu = name || 'Unknown';
            gpuRow.set(info.gpu, adapterCount > 1 ? `GPU (${adapterCount})` : 'GPU');
        });

        this._loadStorage(cancellable, storage => {
            storageHolder.destroy_all_children();
            if (!storage) {
                storageHolder.add_child(this._buildAboutRow('Storage', 'lsblk was not found').actor);
                return;
            }
            info.disk = formatBytes(storage.total);
            this._renderStorage(storageHolder, storage, cancellable);
        });

        return panel;
    }

    // ---- Graphics ----------------------------------------------------------------

    // Same order GNOME Settings uses: the session manager's renderer, then the helper that
    // prints the GL renderer. The PCI database name (lspci) is the last resort, because it
    // is a generic family name ("Xeon E3-1200 v3 ... Graphics Controller").
    _loadGraphics(cancellable, callback) {
        const finish = renderer => {
            this._captureCommand(['lspci', '-mm'], cancellable, (ok, out) => {
                if (cancellable.is_cancelled())
                    return;
                const adapters = ok ? parseLspci(out) : [];
                callback(renderer || adapters.join('\n'), adapters.length);
            });
        };

        const fromHelper = () => {
            const helper = RENDERER_HELPERS.find(path => GLib.file_test(path, GLib.FileTest.EXISTS));
            if (!helper) {
                finish('');
                return;
            }
            this._captureCommand([helper], cancellable, (ok, out) => {
                if (!cancellable.is_cancelled())
                    finish(ok ? cleanRenderer(out) : '');
            });
        };

        Gio.DBus.session.call(
            'org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', ['org.gnome.SessionManager', 'Renderer']),
            GLib.VariantType.new('(v)'), Gio.DBusCallFlags.NONE, 2000, cancellable,
            (conn, res) => {
                if (cancellable.is_cancelled())
                    return;
                let renderer = '';
                try {
                    const [value] = conn.call_finish(res).recursiveUnpack();
                    renderer = cleanRenderer(String(value));
                } catch (e) {
                    // GNOME 50's session manager does not publish a renderer.
                }
                if (renderer)
                    finish(renderer);
                else
                    fromHelper();
            });
    }

    // ---- Memory ------------------------------------------------------------------

    // DDR generation and slot layout are only in the firmware tables, which need root.
    // They are read once on request (one polkit prompt) and kept for next time.
    _loadMemoryDetails(holder, memRow, memKib, info, cancellable) {
        const saved = this._prefs.memoryModules;
        const summary = saved && saved.memKib === memKib ? describeMemory(saved.modules) : null;

        if (summary) {
            // "Dual" rather than "Dual channel" keeps the whole line on one row.
            const channel = summary.channel
                ? `${summary.channel.replace(' channel', '')}${summary.estimated ? ' (est.)' : ''}`
                : '';
            const gb = Math.round(summary.totalBytes / 1024 ** 3);
            info.memory = `${gb} GB ${summary.type}`;
            memRow.set([`${gb} GB ${summary.type}`, summary.sticks, channel].filter(Boolean).join(' · '));
            return;
        }

        if (!GLib.find_program_in_path('dmidecode') || !GLib.find_program_in_path('pkexec'))
            return;

        let busy = false;
        const link = new St.Button({
            style_class: 'oneui-footer-pill oneui-about-link',
            label: 'Show RAM type and sticks (asks for your password)',
            x_expand: true,
        });
        link.connect('clicked', () => {
            if (busy)
                return;
            busy = true;
            link.label = 'Waiting for authorisation…';
            this._captureCommand(['pkexec', 'dmidecode', '-t', '17'], cancellable, (ok, out) => {
                if (cancellable.is_cancelled())
                    return;
                const found = ok ? parseDmidecodeMemory(out) : [];
                if (found.length === 0) {
                    busy = false;
                    link.label = "Couldn't read it. Tap to try again";
                    return;
                }
                this._prefs.memoryModules = {memKib, modules: found};
                this._savePrefs();
                holder.destroy_all_children();
                this._loadMemoryDetails(holder, memRow, memKib, info, cancellable);
            });
        });
        this._attachPressFeedback(link, 0.96);
        holder.add_child(link);
    }

    // ---- Storage -----------------------------------------------------------------

    _loadStorage(cancellable, callback) {
        const attempts = [
            ['lsblk', '--json', '--bytes', '-o', `${LSBLK_COLUMNS},MOUNTPOINTS`],
            ['lsblk', '--json', '--bytes', '-o', `${LSBLK_COLUMNS},MOUNTPOINT`],
        ];
        const next = () => {
            const argv = attempts.shift();
            if (!argv) {
                callback(null);
                return;
            }
            this._captureCommand(argv, cancellable, (ok, out) => {
                if (cancellable.is_cancelled())
                    return;
                try {
                    if (!ok)
                        throw new Error('lsblk failed');
                    callback(summariseStorage(JSON.parse(out)));
                } catch (e) {
                    next();
                }
            });
        };
        next();
    }

    _renderStorage(holder, storage, cancellable) {
        const MAX_MOUNTS = 4;
        const add = (label, value) => {
            const row = this._buildAboutRow(label, value);
            holder.add_child(row.actor);
            return row;
        };
        const withUsage = (path, row, size) => this._filesystemUsage(path, cancellable, fs => {
            if (fs && fs.size > 0)
                row.set(`${size} · ${formatBytes(fs.used)} used`);
        });

        if (storage.drive) {
            add('System drive',
                `${storage.drive.model || storage.drive.kname} · ${formatBytes(storage.drive.size)}`);
        }
        if (storage.root) {
            const size = formatBytes(storage.root.size);
            withUsage('/', add(storage.homeSeparate ? 'System' : 'System/Home', size), size);
        }
        if (storage.home && storage.homeSeparate) {
            const size = formatBytes(storage.home.size);
            withUsage('/home', add('Home', size), size);
        }

        for (const mount of storage.mounts.slice(0, MAX_MOUNTS)) {
            const size = formatBytes(mount.size);
            withUsage(mount.mountpoint,
                add(mount.label || mount.model || mount.kname, size), size);
        }
        if (storage.mounts.length > MAX_MOUNTS)
            add('More', `${storage.mounts.length - MAX_MOUNTS} other mounted drives`);

        add('Total storage',
            `${formatBytes(storage.total)} · ${storage.driveCount} drive${storage.driveCount === 1 ? '' : 's'}`);
    }
}
