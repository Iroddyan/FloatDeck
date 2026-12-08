// Pure parsing and formatting helpers for the About PC sheet.
// No Shell / GTK imports, so they can be tested outside GNOME Shell.

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

// 1000-based, one decimal: "500.1 GB", "3.0 TB" (what GNOME's own About page shows).
export function formatBytes(bytes) {
    const units = ['B', 'kB', 'MB', 'GB', 'TB', 'PB'];
    let value = Number(bytes) || 0;
    let i = 0;
    while (value >= 1000 && i < units.length - 1) {
        value /= 1000;
        i++;
    }
    return i === 0 ? `${value} B` : `${value.toFixed(1)} ${units[i]}`;
}

export function formatGiB(kib) {
    return `${((Number(kib) || 0) / 1048576).toFixed(1)} GiB`;
}

export function cleanBrand(text) {
    return String(text ?? '')
        .replace(/\(R\)/gi, '®')
        .replace(/\(TM\)/gi, '™')
        .replace(/\s+/g, ' ')
        .trim();
}

export function parseCpuinfo(text) {
    const name = /^model name\s*:\s*(.+)$/m.exec(text)?.[1] ?? '';
    const threads = (text.match(/^processor\s*:/gm) ?? []).length;
    return {name: cleanCpuName(name), threads};
}

export function cleanCpuName(raw) {
    return cleanBrand(raw)
        .replace(/\s*@\s*[\d.]+\s*[GM]Hz/i, '')
        .replace(/\s+\d+-Core Processor/i, '')
        .replace(/\s+CPU\b/i, '')
        .replace(/\s+Processor\b/i, '')
        .trim();
}

export function cleanRenderer(raw) {
    return cleanBrand(raw)
        .replace(/^Mesa\s+/i, '')
        .replace(/\/PCIe\/SSE2$/i, '')
        .replace(/\s*\([^)]*(?:LLVM|DRM)[^)]*\)/i, '')
        .trim();
}

// `lspci -mm` lines -> names of display adapters.
export function parseLspci(text) {
    const names = [];
    for (const line of String(text).split('\n')) {
        const fields = [...line.matchAll(/"([^"]*)"/g)].map(m => m[1]);
        if (fields.length < 3 || !/VGA|3D controller|Display controller/i.test(fields[0]))
            continue;
        const vendor = fields[1].replace(/\s+(Corporation|Corp\.?|Inc\.?)$/i, '');
        names.push(cleanBrand(`${vendor} ${fields[2]}`));
    }
    return names;
}

// ---- Memory (from `dmidecode -t 17`) -----------------------------------------------

export function parseDmidecodeMemory(text) {
    const modules = [];
    for (const block of String(text).split(/\n\s*\n/)) {
        if (!/^\s*Memory Device\s*$/m.test(block))
            continue;
        const field = {};
        for (const line of block.split('\n')) {
            const m = /^\s*([^:]+):\s*(.*)$/.exec(line);
            if (m)
                field[m[1].trim()] = m[2].trim();
        }
        const size = /^(\d+)\s*(kB|MB|GB|TB)$/i.exec(field.Size ?? '');
        if (!size)
            continue; // "No Module Installed"
        const mult = {KB: 1024, MB: MIB, GB: GIB, TB: GIB * 1024}[size[2].toUpperCase()];
        const clean = v => (!v || /^(unknown|not specified|<out of spec>)$/i.test(v)) ? '' : v;
        // Older dmidecode prints MHz where newer prints MT/s for the same DDR speed.
        const speedOf = v => clean(v).replace(/^(\d+)\s*MHz$/i, '$1 MT/s');
        modules.push({
            sizeBytes: Number(size[1]) * mult,
            type: clean(field.Type),
            speed: speedOf(field['Configured Memory Speed']) ||
                speedOf(field['Configured Clock Speed']) || speedOf(field.Speed),
            locator: field.Locator ?? '',
            bank: field['Bank Locator'] ?? '',
        });
    }
    return modules;
}

function formatStick(bytes) {
    return bytes >= GIB && bytes % GIB === 0
        ? `${bytes / GIB} GB`
        : `${Math.round(bytes / MIB)} MB`;
}

function channelOf(module) {
    const text = `${module.bank} ${module.locator}`;
    const patterns = [/channel[\s_-]*([A-D0-9])\b/i, /\bDIMM[\s_-]?([A-D])[\s_-]?\d/i, /\bCH(?:AN)?[\s_-]*([A-D0-9])\b/i];
    for (const re of patterns) {
        const m = re.exec(text);
        if (m)
            return m[1].toUpperCase();
    }
    return null;
}

const CHANNEL_NAMES = {1: 'Single channel', 2: 'Dual channel', 3: 'Triple channel', 4: 'Quad channel'};

// Summarises the populated sticks. The channel mode comes from the slot names when they
// say which channel a stick is in; otherwise it is estimated from the stick count.
export function describeMemory(modules) {
    if (modules.length === 0)
        return null;

    const types = [...new Set(modules.map(m => m.type).filter(t => /DDR/i.test(t)))];
    const speeds = [...new Set(modules.map(m => m.speed).filter(Boolean))];
    const bySize = new Map();
    for (const m of modules)
        bySize.set(m.sizeBytes, (bySize.get(m.sizeBytes) ?? 0) + 1);
    const sticks = [...bySize.entries()]
        .sort((a, b) => b[0] - a[0])
        .map(([size, count]) => `${count} × ${formatStick(size)}`)
        .join(' + ');

    const named = modules.map(channelOf);
    let channels = 0;
    let estimated = false;
    if (named.every(Boolean)) {
        channels = new Set(named).size;
    } else if (modules.length <= 4) {
        channels = Math.min(modules.length, 2);
        estimated = true;
    }

    return {
        type: types.join(' / ') || modules[0].type || 'RAM',
        speed: speeds.length === 1 ? speeds[0] : '',
        channel: channels ? (CHANNEL_NAMES[channels] ?? `${channels}-channel`) : '',
        estimated,
        sticks,
        count: modules.length,
        totalBytes: modules.reduce((a, m) => a + m.sizeBytes, 0),
    };
}

// ---- Storage (from `lsblk --json --bytes`) -----------------------------------------

function flattenLsblk(json) {
    const out = [];
    const walk = (node, parent) => {
        const raw = node.mountpoints ?? [node.mountpoint];
        const entry = {
            kname: node.kname || node.name,
            type: node.type ?? '',
            size: Number(node.size) || 0,
            model: String(node.model ?? '').trim(),
            fstype: node.fstype ?? '',
            label: node.label ?? '',
            mountpoints: raw.filter(Boolean),
            parent,
        };
        out.push(entry);
        for (const child of node.children ?? [])
            walk(child, entry);
    };
    for (const node of json?.blockdevices ?? [])
        walk(node, null);
    return out;
}

const SKIPPED_MOUNTS = [/^\/$/, /^\/home$/, /^\/boot/, /^\/efi/, /^\/var\/lib\//, /^\/run\//, /^\/sysroot/, /^\[SWAP\]$/];

export function summariseStorage(json) {
    const nodes = flattenLsblk(json);
    const diskOf = node => {
        let p = node;
        while (p && p.type !== 'disk')
            p = p.parent;
        return p;
    };
    const disks = nodes.filter(n => n.type === 'disk' && !/^(zram|ram|loop)/.test(n.kname));
    const root = nodes.find(n => n.mountpoints.includes('/')) ?? null;
    const home = nodes.find(n => n.mountpoints.includes('/home')) ?? root;

    const describe = node => node && {
        kname: node.kname, size: node.size, fstype: node.fstype,
    };
    const rootDisk = root ? diskOf(root) : null;

    const mounts = [];
    const seen = new Set();
    for (const node of nodes) {
        if (node.type === 'loop' || node.type === 'rom')
            continue;
        for (const mountpoint of node.mountpoints) {
            if (seen.has(mountpoint) || SKIPPED_MOUNTS.some(re => re.test(mountpoint)))
                continue;
            seen.add(mountpoint);
            mounts.push({
                mountpoint,
                kname: node.kname,
                label: node.label,
                fstype: node.fstype,
                size: node.size,
                model: diskOf(node)?.model ?? '',
            });
        }
    }

    return {
        total: disks.reduce((sum, d) => sum + d.size, 0),
        driveCount: disks.length,
        drive: rootDisk && {kname: rootDisk.kname, model: rootDisk.model, size: rootDisk.size},
        root: describe(root),
        home: describe(home),
        homeSeparate: Boolean(home && home !== root),
        mounts,
    };
}

// ---- Report ------------------------------------------------------------------------

// Same layout as GNOME Settings' "System Details Report".
export function buildReport(info, now = new Date()) {
    const pad = n => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
        `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const line = (key, value) => `- **${key}:**`.padEnd(51) + (value || 'Unknown');
    return [
        '# System Details Report',
        '---',
        '',
        '## Report details',
        line('Date generated', stamp),
        '',
        '## Hardware Information:',
        line('Hardware Model', info.model),
        line('Memory', info.memory),
        line('Processor', info.cpu),
        line('Graphics', info.gpu),
        line('Disk Capacity', info.disk),
        '',
        '## Software Information:',
        line('Firmware Version', info.firmware),
        line('OS Name', info.os),
        line('OS Type', info.osType),
        line('GNOME Version', info.gnome),
        line('Windowing System', info.windowing),
        line('Kernel Version', info.kernel),
        '',
    ].join('\n');
}
