/*
  Copyright (c) 2018, Chris Monahan <chris@corecoding.com>

  Redistribution and use in source and binary forms, with or without
  modification, are permitted provided that the following conditions are met:
    * Redistributions of source code must retain the above copyright
      notice, this list of conditions and the following disclaimer.
    * Redistributions in binary form must reproduce the above copyright
      notice, this list of conditions and the following disclaimer in the
      documentation and/or other materials provided with the distribution.
    * Neither the name of the GNOME nor the names of its contributors may be
      used to endorse or promote products derived from this software without
      specific prior written permission.

  THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
  ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
  WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
  DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER BE LIABLE FOR ANY
  DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
  (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
  LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND
  ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
  (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
  SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import {CacheFile} from './helpers/cacheFile.js';

const TOP_N = 10;
const CLK_TCK = 100; // Linux USER_HZ is almost always 100

// Flag in /proc/<pid>/stat that marks kernel threads (PF_KTHREAD in the kernel's sched.h)
const KERNEL_THREAD_FLAG = 0x00200000;

// The kernel cuts process names to this many characters
const MAX_KERNEL_NAME = 15;

// Browsers name their helper processes after the task ("Isolated Web Content"), which does not
// say what they belong to. These programs are listed under their own name instead.
const GROUPED_PROGRAMS = new Set(['firefox', 'firefox-bin', 'firefox-esr', 'librewolf', 'thunderbird', 'thunderbird-bin']);

// Longest time to keep reading processes before letting the Shell draw
const BATCH_MICROSECONDS = 1500;

// Lists kept for every snapshot
const LIST_CPU = 0;
const LIST_MEMORY = 1;
const LIST_NETWORK = 2;
const ROWS_PER_SNAPSHOT = 3 * TOP_N;

/** Name of the systemd unit or container on a line of ss, such as ollama for ollama.service. */
function serviceName(line) {
    const unit = line.match(/cgroup:\S*\/([^/\s]+)\.(?:service|scope)/)?.[1];
    return unit
        ?.replace(/\\x([0-9a-f]{2})/g, (_match, code) => String.fromCharCode(parseInt(code, 16)))
        .replace(/@.*$/, '') // instance
        .replace(/-(?:\d+|[0-9a-f]{12,})$/, '') // PID or container id
        .replace(/^app-(?:gnome-|flatpak-)?/, '') || null;
}

/**
 * Ring buffer of top-N snapshots in typed arrays, about 350 bytes each. Process names are
 * shared through a reference counted table, so names that age out are released.
 */
class SnapshotStore {
    constructor() {
        this.clear();
    }

    clear() {
        this.length = 0;
        this._head = 0;
        this._names = ['']; // id 0 marks an empty row
        this._refs = [0];
        this._freeIds = [];
        this._idByName = new Map();
        this._allocate(64);
    }

    _allocate(capacity) {
        this._capacity = capacity;
        this._times = new Float64Array(capacity);
        this._ids = new Uint32Array(capacity * ROWS_PER_SNAPSHOT);
        this._values = new Float32Array(capacity * ROWS_PER_SNAPSHOT);
        this._counts = new Uint16Array(capacity * ROWS_PER_SNAPSHOT);
        // Download part of the values in the network list
        this._received = new Float32Array(capacity * TOP_N);
    }

    /**
     * Pack a range of snapshots into a block that can be read on its own: one line of JSON
     * with the names used, then the raw columns.
     */
    serialize(from, to) {
        const length = to - from;
        const columns = this._columns().map(([column, width]) => {
            const packed = new column.constructor(length * width);
            for (let i = 0; i < length; i++) {
                const start = this._slot(from + i) * width;
                packed.set(column.subarray(start, start + width), i * width);
            }
            return packed;
        });

        // Ids are reused over time, so number the names within the block
        const ids = columns[1];
        const names = [''];
        const blockIds = new Map([[0, 0]]);
        for (let i = 0; i < ids.length; i++) {
            if (!blockIds.has(ids[i])) {
                blockIds.set(ids[i], names.length);
                names.push(this._names[ids[i]]);
            }
            ids[i] = blockIds.get(ids[i]);
        }

        const header = { version: 2, length, rows: ROWS_PER_SNAPSHOT, names };
        const parts = [
            new TextEncoder().encode(`${JSON.stringify(header)}\n`),
            ...columns.map(column => new Uint8Array(column.buffer)),
        ];
        const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
        let offset = 0;
        for (const part of parts) {
            bytes.set(part, offset);
            offset += part.length;
        }
        return bytes;
    }

    /** Append serialized blocks. Returns false when it had to stop at an unreadable one. */
    deserialize(bytes) {
        let offset = 0;
        while (offset < bytes.length) {
            const headerEnd = bytes.indexOf(10, offset);
            let header;
            try {
                header = JSON.parse(new TextDecoder().decode(bytes.subarray(offset, headerEnd)));
            } catch (e) {
                return false;
            }
            const { version, length, rows, names } = header;
            if (version !== 2 || rows !== ROWS_PER_SNAPSHOT || !Number.isInteger(length) || !Array.isArray(names))
                return false;

            offset = headerEnd + 1;
            const columns = [];
            for (const [column, width] of this._columns()) {
                const end = offset + length * width * column.BYTES_PER_ELEMENT;
                if (end > bytes.length)
                    return false;
                columns.push(new column.constructor(bytes.slice(offset, end).buffer));
                offset = end;
            }

            const [times, ids, values, counts, received] = columns;
            if (ids.some(id => typeof names[id] !== 'string'))
                return false;
            for (let i = 0; i < length; i++) {
                this.push(times[i]);
                const to = this._slot(this.length - 1) * ROWS_PER_SNAPSHOT;
                const from = i * ROWS_PER_SNAPSHOT;
                for (let row = 0; row < ROWS_PER_SNAPSHOT; row++) {
                    const id = ids[from + row];
                    this._ids[to + row] = id === 0 ? 0 : this._acquireId(names[id]);
                }
                this._values.set(values.subarray(from, from + ROWS_PER_SNAPSHOT), to);
                this._counts.set(counts.subarray(from, from + ROWS_PER_SNAPSHOT), to);
                this._received.set(received.subarray(i * TOP_N, (i + 1) * TOP_N), this._slot(this.length - 1) * TOP_N);
            }
        }
        return true;
    }

    // Typed arrays and their number of entries per snapshot
    _columns() {
        return [
            [this._times, 1],
            [this._ids, ROWS_PER_SNAPSHOT],
            [this._values, ROWS_PER_SNAPSHOT],
            [this._counts, ROWS_PER_SNAPSHOT],
            [this._received, TOP_N],
        ];
    }

    _grow() {
        const {_times: times, _ids: ids, _values: values, _counts: counts, _received: received} = this;
        const slots = Array.from({ length: this.length }, (_v, i) => this._slot(i));
        this._allocate(this._capacity * 2);
        slots.forEach((slot, i) => {
            const from = slot * ROWS_PER_SNAPSHOT;
            const to = from + ROWS_PER_SNAPSHOT;
            this._times[i] = times[slot];
            this._ids.set(ids.subarray(from, to), i * ROWS_PER_SNAPSHOT);
            this._values.set(values.subarray(from, to), i * ROWS_PER_SNAPSHOT);
            this._counts.set(counts.subarray(from, to), i * ROWS_PER_SNAPSHOT);
            this._received.set(received.subarray(slot * TOP_N, (slot + 1) * TOP_N), i * TOP_N);
        });
        this._head = 0;
    }

    _slot(index) {
        return (this._head + index) % this._capacity;
    }

    _acquireId(name) {
        let id = this._idByName.get(name);
        if (id === undefined) {
            id = this._freeIds.length ? this._freeIds.pop() : this._names.length;
            this._names[id] = name;
            this._refs[id] = 0;
            this._idByName.set(name, id);
        }
        this._refs[id]++;
        return id;
    }

    _releaseId(id) {
        if (id === 0 || --this._refs[id] > 0)
            return;
        this._idByName.delete(this._names[id]);
        this._names[id] = '';
        this._freeIds.push(id);
    }

    timeAt(index) {
        return this._times[this._slot(index)];
    }

    push(time) {
        if (this.length === this._capacity)
            this._grow();
        this._times[this._slot(this.length)] = time;
        this.length++;
    }

    dropBefore(cutoff) {
        while (this.length > 0 && this.timeAt(0) < cutoff) {
            for (const list of [LIST_CPU, LIST_MEMORY, LIST_NETWORK])
                this.setList(0, list, [], null);
            this._head = (this._head + 1) % this._capacity;
            this.length--;
        }
    }

    setList(index, list, rows, valueKey) {
        const base = this._slot(index) * ROWS_PER_SNAPSHOT + list * TOP_N;
        for (let i = 0; i < TOP_N; i++) {
            const row = rows[i];
            const oldId = this._ids[base + i];
            this._ids[base + i] = row ? this._acquireId(row.name) : 0;
            this._values[base + i] = row ? row[valueKey] : 0;
            this._counts[base + i] = row ? row.count : 0;
            this._releaseId(oldId);
            if (list === LIST_NETWORK)
                this._received[this._slot(index) * TOP_N + i] = row ? row.rx : 0;
        }
    }

    /** The network list with its values split into download and upload. */
    getNetworkList(index) {
        const base = this._slot(index) * TOP_N;
        return this.getList(index, LIST_NETWORK).map(({ name, value, count }, i) => {
            const rx = this._received[base + i];
            return { name, count, rx, tx: Math.max(0, value - rx) };
        });
    }

    getList(index, list) {
        const base = this._slot(index) * ROWS_PER_SNAPSHOT + list * TOP_N;
        const rows = [];
        for (let i = base; i < base + TOP_N && this._ids[i] !== 0; i++)
            rows.push({ name: this._names[this._ids[i]], value: this._values[i], count: this._counts[i] });
        return rows;
    }

    /** Value of one process in a snapshot, or null when it was outside the top list. */
    getValue(index, list, name) {
        const id = this._idByName.get(name);
        if (id === undefined)
            return null;
        const base = this._slot(index) * ROWS_PER_SNAPSHOT + list * TOP_N;
        for (let i = base; i < base + TOP_N; i++) {
            if (this._ids[i] === id)
                return this._values[i];
        }
        return null;
    }

    /** Index of the snapshot closest to a time, or -1 when empty. */
    nearestIndex(time) {
        let lo = 0;
        let hi = this.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (this.timeAt(mid) < time)
                lo = mid + 1;
            else
                hi = mid;
        }
        if (lo > 0 && time - this.timeAt(lo - 1) < this.timeAt(lo) - time)
            lo--;
        return this.length ? lo : -1;
    }
}

export const ProcessSampler = GObject.registerClass({
    GTypeName: 'VitalsProcessSampler',
}, class ProcessSampler extends GObject.Object {

    _init(settings) {
        super._init();
        this._settings = settings;
        this._prev = new Map();
        this._kernelThreads = new Set(); // PIDs that never need to be read again
        this._nameByPid = new Map();
        this._batchId = 0;
        this._snapshots = new SnapshotStore();
        this._cacheFile = new CacheFile('processes.bin');
        this._unsaved = 0; // newest snapshots that are not in the cache file
        this._lastSampleAt = 0;
        this._ncpus = Math.max(1, GLib.get_num_processors());
        this._pageSize = this._detectPageSize();
        this._memTotalBytes = 0;
        this._enabled = false;

        this._ssPath = GLib.find_program_in_path('ss');
        this._netBusy = false;
        this._netPrev = null;
        this._netPrevAt = 0;
        this._latestTopNetwork = [];
    }

    setEnabled(enabled) {
        this._enabled = !!enabled;
        if (!this._enabled)
            this.clear();
    }

    clear() {
        this._snapshots.clear();
        this._unsaved = 0;
        this.stop();
        this._prev.clear();
        this._lastSampleAt = 0;
        this._netPrev = null;
        this._netPrevAt = 0;
        this._latestTopNetwork = [];
    }

    /** Drop a sample that is still being read. */
    stop() {
        if (this._batchId) {
            GLib.source_remove(this._batchId);
            this._batchId = 0;
        }
    }

    /** Forget everything, including what was saved. */
    discard() {
        this.clear();
        this._cacheFile.delete();
    }

    save(sync = false) {
        const live = this._snapshots.length;
        this._cacheFile.save(live, all => {
            const from = all ? 0 : Math.max(0, live - this._unsaved);
            // The newest snapshot can still get its network list, so leave it for later
            const to = sync ? live : Math.max(from, live - 1);
            this._unsaved = live - to;
            return { bytes: this._snapshots.serialize(from, to), entries: to - from };
        }, sync);
    }

    load() {
        this._cacheFile.load(contents => {
            const intact = this._snapshots.deserialize(contents);
            const entries = this._snapshots.length;
            this._snapshots.dropBefore(Date.now() / 1000 - this._maxAge());
            return { entries, intact };
        });
    }

    _maxAge() {
        return Math.max(60, this._settings.get_int('history-duration'));
    }

    /** Read all processes in small batches while the main loop is idle, then store a snapshot. */
    sample() {
        if (!this._enabled || this._batchId)
            return;

        let pids;
        try {
            pids = this._listPids();
        } catch (e) {
            return;
        }

        this._refreshMemTotal();
        this._sampleNetworkAsync();

        const now = Date.now() / 1000;
        const next = new Map();
        let index = 0;
        this._batchId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            const batchEnd = GLib.get_monotonic_time() + BATCH_MICROSECONDS;
            while (index < pids.length && GLib.get_monotonic_time() < batchEnd) {
                const entry = this._readStatSync(pids[index++]);
                if (entry)
                    next.set(`${entry.pid}:${entry.starttime}`, entry);
            }
            if (index < pids.length)
                return GLib.SOURCE_CONTINUE;

            this._batchId = 0;
            this._storeSnapshot(now, next);
            return GLib.SOURCE_REMOVE;
        });
    }

    _storeSnapshot(now, next) {
        const hadPrev = this._prev.size > 0;
        const dwell = this._lastSampleAt > 0
            ? Math.max(0.5, now - this._lastSampleAt)
            : Math.max(1, this._settings.get_int('update-time'));

        if (hadPrev) {
            const cpuByName = new Map();
            const memByName = new Map();

            const childTicks = this._finishedChildTicks(next);

            for (const [id, entry] of next) {
                const prev = this._prev.get(id);
                // New processes have no prior sample; their cpuTime so far all fell in this dwell
                const deltaTicks = entry.cpuTime - (prev?.cpuTime ?? 0) + childTicks.get(id);
                if (deltaTicks > 0) {
                    // Process-level utime+stime (not per-core); normalize to share of all CPUs
                    const cpu = Math.max(0, (deltaTicks / CLK_TCK) / dwell / this._ncpus);
                    const row = cpuByName.get(entry.name) || {
                        name: entry.name,
                        cpu: 0,
                        count: 0,
                    };
                    row.cpu += cpu;
                    row.count += 1;
                    cpuByName.set(entry.name, row);
                }

                if (entry.rssBytes > 0) {
                    const row = memByName.get(entry.name) || {
                        name: entry.name,
                        rss: 0,
                        pids: [],
                        count: 0,
                    };
                    row.rss += entry.rssBytes;
                    row.pids.push(entry.pid);
                    row.count += 1;
                    memByName.set(entry.name, row);
                }
            }

            const topCpu = Array.from(cpuByName.values()).sort((a, b) => b.cpu - a.cpu);
            const topMemory = this._topMemory(Array.from(memByName.values()));

            this._snapshots.dropBefore(now - this._maxAge());
            this._snapshots.push(now);
            this._unsaved++;
            const newest = this._snapshots.length - 1;
            this._snapshots.setList(newest, LIST_CPU, topCpu, 'cpu');
            this._snapshots.setList(newest, LIST_MEMORY, topMemory, 'bytes');
            this._snapshots.setList(newest, LIST_NETWORK, this._latestTopNetwork, 'net');
        }

        this._prev = next;
        this._nameByPid = new Map(Array.from(next.values(), entry => [entry.pid, entry.name]));
        this._lastSampleAt = now;
    }

    // Ranked without the memory that processes share, such as libraries, as it would be counted
    // again for each of them. System Monitor does the same. That takes another file per process,
    // so programs whose total is too small to make the list are skipped.
    _topMemory(rows) {
        const top = [];
        for (const row of rows.sort((a, b) => b.rss - a.rss)) {
            if (top.length >= TOP_N && row.rss <= top[TOP_N - 1].bytes)
                break;
            row.bytes = row.pids.reduce((sum, pid) => sum + this._readOwnMemory(pid), 0);
            top.push(row);
            top.sort((a, b) => b.bytes - a.bytes);
        }
        return top;
    }

    /**
     * CPU time of processes that ended since the previous sample, by the process that started them.
     * Compilers and scripts run many programs that are too short to ever be sampled themselves.
     */
    _finishedChildTicks(next) {
        const ticks = new Map();
        const idByPid = new Map();
        for (const [id, entry] of next) {
            ticks.set(id, entry.childTime - (this._prev.get(id)?.childTime ?? 0));
            idByPid.set(entry.pid, id);
        }

        // The kernel adds the whole life of a process to its parent when it ends. Take off what
        // was already counted while it ran. An orphan is added to an ancestor further up instead.
        const prevByPid = new Map(Array.from(this._prev.values(), entry => [entry.pid, entry]));
        for (const [id, entry] of this._prev) {
            if (next.has(id))
                continue;
            let counted = entry.cpuTime + entry.childTime;
            let parent = entry;
            const seen = new Set();
            while (counted > 0 && (parent = prevByPid.get(parent.parentPid)) && !seen.has(parent)) {
                seen.add(parent);
                const parentId = idByPid.get(parent.pid);
                const available = Math.max(0, ticks.get(parentId) ?? 0);
                const taken = Math.min(counted, available);
                if (taken > 0)
                    ticks.set(parentId, available - taken);
                counted -= taken;
            }
        }
        return ticks;
    }

    getNearest(unixSeconds) {
        const index = this._snapshots.nearestIndex(unixSeconds);
        if (index < 0)
            return null;

        // Chart history can extend earlier than process capture (e.g. older cache).
        // Don't show an unrelated snapshot from another time.
        const t = this._snapshots.timeAt(index);
        const interval = Math.max(1, this._settings.get_int('update-time'));
        if (Math.abs(t - unixSeconds) > interval * 1.5)
            return null;

        return {
            t,
            topCpu: this._snapshots.getList(index, LIST_CPU)
                .map(({ name, value, count }) => ({ name, count, cpu: value })),
            topMemory: this._snapshots.getList(index, LIST_MEMORY)
                .map(({ name, value, count }) => ({ name, count, bytes: value, mem: this._memFraction(value) })),
            topNetwork: this._snapshots.getNetworkList(index),
        };
    }

    _memFraction(bytes) {
        return this._memTotalBytes > 0 ? bytes / this._memTotalBytes : 0;
    }

    /**
     * Build the chart lines for one process name from archived top-N snapshots: download and
     * upload for the network, otherwise a single one. Points are null when that process was
     * outside the top list at that time.
     */
    getProcessSeries(processName, metricId) {
        const list = metricId === 'memory' ? LIST_MEMORY : LIST_CPU;
        const valuesAt = index => {
            if (metricId === 'network') {
                const row = this._snapshots.getNetworkList(index).find(({ name }) => name === processName);
                return [row?.rx ?? null, row?.tx ?? null];
            }
            const v = this._snapshots.getValue(index, list, processName);
            return [v !== null && list === LIST_MEMORY ? this._memFraction(v) : v];
        };

        const maxGap = Math.max(1, this._settings.get_int('update-time')) * 3;
        const lines = metricId === 'network' ? [[], []] : [[]];
        for (let i = 0; i < this._snapshots.length; i++) {
            const t = this._snapshots.timeAt(i);
            // Break the line where nothing was sampled, e.g. during suspend
            const gap = i > 0 && t - this._snapshots.timeAt(i - 1) > maxGap;
            const values = valuesAt(i);
            lines.forEach((line, n) => {
                if (gap)
                    line.push({ t: this._snapshots.timeAt(i - 1) + maxGap / 3, v: null });
                line.push({ t, v: values[n] });
            });
        }
        return lines;
    }

    _sampleNetworkAsync() {
        if (!this._ssPath || this._netBusy)
            return;

        this._netBusy = true;
        let proc;
        try {
            // TCP sockets with process owners, services and byte counters (iproute2)
            proc = Gio.Subprocess.new(
                [this._ssPath, '-H', '-tnopi', '--cgroup'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            this._netBusy = false;
            return;
        }

        proc.communicate_utf8_async(null, null, (sub, res) => {
            try {
                const [, stdout] = sub.communicate_utf8_finish(res);
                this._ingestSsOutput(stdout || '');
            } catch (e) {
                // ss missing counters / permission — leave previous network tops
            } finally {
                this._netBusy = false;
            }
        });
    }

    _ingestSsOutput(text) {
        const sockets = new Map(); // addresses -> { owner, name, sent, recv }
        let socket = null;

        for (const line of text.split('\n')) {
            // Socket lines start at column 0, their counters follow on indented lines
            if (/^\S/.test(line)) {
                socket = null;
                const user = line.match(/users:\(\("([^"]+)",pid=(\d+)/);
                // The process is only visible for the user's own programs, the service always is
                const name = user ? this._nameByPid.get(user[2]) ?? user[1] : serviceName(line);
                if (name) {
                    socket = { owner: user?.[2] ?? name, name, sent: 0, recv: 0 };
                    sockets.set(line.split(/\s+/).slice(3, 5).join(' '), socket);
                }
            }
            if (!socket)
                continue;

            socket.sent = Number(line.match(/bytes_sent:(\d+)/)?.[1] ?? socket.sent);
            socket.recv = Number(line.match(/bytes_received:(\d+)/)?.[1] ?? socket.recv);
        }

        const now = Date.now() / 1000;
        if (this._netPrev && this._netPrevAt > 0) {
            const dwell = Math.max(0.5, now - this._netPrevAt);
            const byName = new Map();

            // Per socket, so that one that closed does not hide the traffic of the others
            for (const [addresses, { owner, name, sent, recv }] of sockets) {
                let prev = this._netPrev.get(addresses);
                // Everything on a new connection is from this dwell
                if (!prev || prev.sent > sent || prev.recv > recv)
                    prev = { sent: 0, recv: 0 };
                const tx = (sent - prev.sent) / dwell;
                const rx = (recv - prev.recv) / dwell;
                if (tx + rx <= 0)
                    continue;
                const row = byName.get(name) || { name, tx: 0, rx: 0, net: 0, owners: new Set() };
                row.tx += tx;
                row.rx += rx;
                row.net += tx + rx;
                row.owners.add(owner);
                byName.set(name, row);
            }

            const scored = Array.from(byName.values(), row => ({ ...row, count: row.owners.size }));
            scored.sort((a, b) => b.net - a.net);
            this._latestTopNetwork = scored.slice(0, TOP_N);

            // Refresh the newest history sample so scrubbing sees current tops sooner
            if (this._snapshots.length > 0)
                this._snapshots.setList(this._snapshots.length - 1, LIST_NETWORK, this._latestTopNetwork, 'net');
        }

        this._netPrev = sockets;
        this._netPrevAt = now;
    }

    // 4K on x86, but ARM kernels may use 16K or 64K pages. The same address space size is
    // reported in pages by statm and in kB by status.
    _detectPageSize() {
        try {
            const decoder = new TextDecoder('utf-8');
            const pages = parseInt(decoder.decode(GLib.file_get_contents('/proc/self/statm')[1]), 10);
            const status = decoder.decode(GLib.file_get_contents('/proc/self/status')[1]);
            const kb = parseInt(status.match(/^VmSize:\s+(\d+)\s+kB/m)[1], 10);
            const size = 2 ** Math.round(Math.log2(kb * 1024 / pages));
            return size >= 4096 ? size : 4096;
        } catch (e) {
            return 4096;
        }
    }

    _refreshMemTotal() {
        try {
            const [ok, bytes] = GLib.file_get_contents('/proc/meminfo');
            if (!ok)
                return;
            const text = new TextDecoder('utf-8').decode(bytes);
            const match = text.match(/^MemTotal:\s+(\d+)\s+kB/m);
            if (match)
                this._memTotalBytes = parseInt(match[1], 10) * 1024;
        } catch (e) {
            // keep previous
        }
    }

    // Everything in /proc except kernel threads that were identified earlier
    _listPids() {
        const dir = GLib.Dir.open('/proc', 0);
        const pids = [];
        const kernelThreads = new Set();
        let name;
        while ((name = dir.read_name()) !== null) {
            const code = name.charCodeAt(0);
            if (code < 48 || code > 57) // not a digit
                continue;
            if (this._kernelThreads.has(name))
                kernelThreads.add(name);
            else
                pids.push(name);
        }
        dir.close();
        // Forget threads that ended, since their PIDs can be used again
        this._kernelThreads = kernelThreads;
        return pids;
    }

    /** The name to show for a process, given the possibly cut off one from the kernel. */
    _lookUpName(pid, kernelName) {
        try {
            const program = GLib.path_get_basename(GLib.file_read_link(`/proc/${pid}/exe`));
            if (GROUPED_PROGRAMS.has(program))
                return program.replace(/-bin$/, '');
        } catch (e) {
            // only readable for the user's own processes
        }

        if (kernelName.length < MAX_KERNEL_NAME)
            return kernelName;
        try {
            const bytes = GLib.file_get_contents(`/proc/${pid}/cmdline`)[1];
            // The program itself, or the script that an interpreter runs
            for (const arg of new TextDecoder('utf-8').decode(bytes).split('\0').slice(0, 2)) {
                const name = arg.substring(arg.lastIndexOf('/') + 1);
                if (!name.startsWith(kernelName))
                    continue;
                const end = name.indexOf(' ', kernelName.length);
                return name.substring(0, end < 0 ? name.length : end).replace(/:$/, '');
            }
        } catch (e) {
            // the process is gone
        }
        return kernelName;
    }

    _readOwnMemory(pid) {
        try {
            const bytes = GLib.file_get_contents(`/proc/${pid}/statm`)[1];
            const [, resident, shared] = new TextDecoder('utf-8').decode(bytes).split(' ');
            return (resident - shared) * this._pageSize;
        } catch (e) {
            return 0; // the process is gone
        }
    }

    _readStatSync(pid) {
        try {
            const path = `/proc/${pid}/stat`;
            const [ok, bytes] = GLib.file_get_contents(path);
            if (!ok)
                return null;
            const text = new TextDecoder('utf-8').decode(bytes);
            const open = text.indexOf('(');
            const close = text.lastIndexOf(')');
            if (open < 0 || close < 0)
                return null;
            const comm = text.substring(open + 1, close);
            const rest = text.substring(close + 2).trim().split(/\s+/);
            if (parseInt(rest[6], 10) & KERNEL_THREAD_FLAG) {
                this._kernelThreads.add(pid);
                return null;
            }
            // After comm: state(0), ppid(1) … flags(6) … utime(11), stime(12), cutime(13), cstime(14), … starttime(19), … rss(21)
            const utime = parseInt(rest[11], 10);
            const stime = parseInt(rest[12], 10);
            const childTime = parseInt(rest[13], 10) + parseInt(rest[14], 10);
            const starttime = parseInt(rest[19], 10);
            const rssPages = parseInt(rest[21], 10);
            if (!Number.isFinite(utime) || !Number.isFinite(stime))
                return null;
            // A name is looked up once, and again only if the process renames itself
            const known = this._prev.get(`${pid}:${starttime}`);
            return {
                pid,
                starttime,
                kernelName: comm,
                name: known?.kernelName === comm ? known.name : this._lookUpName(pid, comm),
                cpuTime: utime + stime,
                parentPid: rest[1],
                childTime, // of children that ended
                rssBytes: Number.isFinite(rssPages) ? rssPages * this._pageSize : 0,
            };
        } catch (e) {
            return null;
        }
    }
});
