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

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Cairo from 'cairo';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

const GRAPH_WIDTH_MIN = 280;
const GRAPH_HEIGHT = 120;
const PLOT_PAD_Y = 8;
const LINE_WIDTH = 2.5;
const EXTRA_LINE_WIDTH = 1.5;
const SCRUB_PROC_LIMIT = 10;

// Room for the line width above and below the plotted range
const PLOT_TOP = PLOT_PAD_Y / 2;
const PLOT_HEIGHT = GRAPH_HEIGHT - PLOT_PAD_Y * 1.5;
// Keeps the rounded line ends from being cut off at the edges
const PLOT_PAD_X = 2;
// Gaps up to this many pixels are drawn through, such as a quick logout on a one hour chart
const MAX_JOINED_GAP = 3;

// Smallest full-scale value for network rates, so idle chatter does not fill the chart
const MIN_RATE_SCALE = 10 * 1024;

// `setting` turns the sensor's section on in preferences; without it there is no tab
const METRICS = [
    { id: 'cpu', label: 'CPU', key: '_processor_usage_', setting: 'show-processor' },
    { id: 'memory', label: 'Memory', key: '_memory_usage_', setting: 'show-memory' },
    { id: 'network', label: 'Network', key: '__network-rx_max__', setting: 'show-network', autoScale: true },
    { id: 'gpu', label: 'GPU', key: '_gpu#1_usage_', setting: 'show-gpu' },
];

// Second and later lines: network upload, additional GPUs
const EXTRA_LINE_COLORS = [
    [0.95, 0.70, 0.35],
    [0.45, 0.80, 0.60],
    [0.75, 0.60, 0.90],
];

// Round up to 1, 2 or 5 times a power of ten so the scale does not move on every poll
function niceCeil(value) {
    const base = 10 ** Math.floor(Math.log10(value));
    const step = [1, 2, 5, 10].find(s => s * base >= value) ?? 10;
    return step * base;
}

/** Index of the last sample at or before a time, or -1. */
function lastIndexBefore(samples, time) {
    let lo = 0;
    let hi = samples.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (samples[mid].t <= time)
            lo = mid + 1;
        else
            hi = mid;
    }
    return lo - 1;
}

/** Index of the closest sample that has a value next to a time, or -1. */
function nearestIndex(samples, time) {
    const before = lastIndexBefore(samples, time);
    let best = -1;
    for (const i of [before, before + 1]) {
        if (!samples[i] || samples[i].v === null)
            continue;
        if (best < 0 || Math.abs(samples[i].t - time) < Math.abs(samples[best].t - time))
            best = i;
    }
    return best;
}

// Shorter views than the whole history, in seconds
const SHORT_RANGES = [60, 300];
// A view needs at least this many readings to be worth showing
const MIN_RANGE_READINGS = 10;

// While scrolling, the chart runs one update behind so the next reading is there in time.
// This allows for updates that arrive a little late.
const SCROLL_SLACK_SECONDS = 0.5;

/**
 * The visible part of the chart. Its first child is a canvas that extends beyond the right
 * edge by `overhang` pixels, which is what scrolls into view.
 */
const ChartViewport = GObject.registerClass({
    GTypeName: 'VitalsHistoryChartViewport',
}, class ChartViewport extends St.Widget {
    _init(params) {
        super._init(params);
        this._overhang = 0;
    }

    set overhang(pixels) {
        if (pixels === this._overhang)
            return;
        this._overhang = pixels;
        this.queue_relayout();
    }

    vfunc_get_preferred_width(_forHeight) {
        return [GRAPH_WIDTH_MIN, GRAPH_WIDTH_MIN];
    }

    vfunc_get_preferred_height(_forWidth) {
        return [GRAPH_HEIGHT, GRAPH_HEIGHT];
    }

    vfunc_allocate(box) {
        this.set_allocation(box);
        const [canvas, playhead] = this.get_children();
        const childBox = new Clutter.ActorBox({ x1: 0, y1: 0, x2: box.get_width() + this._overhang, y2: box.get_height() });
        canvas.allocate(childBox);
        childBox.x2 = playhead.get_preferred_width(-1)[1];
        playhead.allocate(childBox);
    }
});

function colorForNorm(norm) {
    const t = Math.max(0, Math.min(1, norm));
    return {
        r: (90 + t * 150) / 255,
        g: (140 - t * 70) / 255,
        b: (220 - t * 120) / 255,
        a: 0.75 + t * 0.25,
    };
}

export const HistoryChartMenuItem = GObject.registerClass({
    GTypeName: 'VitalsHistoryChartMenuItem',
    Signals: {
        'scrub': { param_types: [GObject.TYPE_DOUBLE] },
        'scrub-view-changed': {},
    },
}, class HistoryChartMenuItem extends PopupMenu.PopupBaseMenuItem {

    _init(values, settings) {
        super._init({
            reactive: true,
            can_focus: false,
            hover: false,
            activate: false,
            style_class: 'vitals-history-chart-item',
        });
        // Not a clickable row, so no menu highlight. It stays reactive because the theme
        // dims the text of items that are not.
        this.track_hover = false;

        this._values = values;
        this._settings = settings;
        this._metric = 'cpu';
        this._lines = [];
        this._samples = []; // the line that scrubbing follows
        this._plotLines = [];
        this._tMin = 0;
        this._tMax = 1;
        this._scrubIndex = -1;
        this._hovering = false;
        this._pinned = false;
        this._processFocusName = null;
        this._seriesDirty = false;
        this._tabButtons = {};
        this._lastProcessSample = null;
        this._lastPlayX = -1;
        this._graphWidth = GRAPH_WIDTH_MIN;
        this._pinnedTime = -1;
        this._range = 0; // seconds shown, or 0 for the whole history
        this._rangeButtons = new Map();

        this.setOrnament(PopupMenu.Ornament.HIDDEN);

        this._box = new St.BoxLayout({
            layout_manager: new Clutter.BoxLayout({ orientation: Clutter.Orientation.VERTICAL }),
            x_expand: true,
            style_class: 'vitals-history-chart-box',
        });
        this.add_child(this._box);

        this._tabs = new St.BoxLayout({
            style_class: 'vitals-history-chart-tabs',
            x_expand: true,
        });
        this._box.add_child(this._tabs);

        for (const metric of METRICS) {
            const btn = new St.Button({
                style_class: 'vitals-history-chart-tab',
                label: _(metric.label),
                toggle_mode: true,
                can_focus: false,
                x_expand: true,
            });
            btn.connect('clicked', () => {
                this._setMetric(metric.id);
            });
            this._tabs.add_child(btn);
            this._tabButtons[metric.id] = btn;
        }

        this._status = new St.Label({
            text: _('Collecting history…'),
            style_class: 'vitals-history-chart-status',
        });
        this._box.add_child(this._status);

        this._ranges = new St.BoxLayout({
            style_class: 'vitals-history-ranges',
            x_align: Clutter.ActorAlign.END,
            x_expand: true,
        });
        this._box.add_child(this._ranges);

        this._graphCard = new St.Bin({
            style_class: 'vitals-history-graph-card',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.START,
        });

        this._graph = new ChartViewport({
            style_class: 'vitals-history-graph',
            reactive: true,
            track_hover: true,
            x_expand: true,
            clip_to_allocation: true,
        });
        this._graph.connect('notify::allocation', () => {
            this._onGraphAllocationChanged();
        });
        this._canvas = new St.DrawingArea();
        this._canvas.connect('repaint', this._onRepaint.bind(this));
        // Separate actor, so moving the playhead does not redraw the graph
        this._playhead = new St.Widget({
            style_class: 'vitals-history-playhead',
            opacity: 0,
        });
        this._graph.add_child(this._canvas);
        this._graph.add_child(this._playhead);
        this._graphCard.set_child(this._graph);
        this._box.add_child(this._graphCard);

        this._graph.connect('enter-event', () => {
            this._hovering = true;
            // Stop where it is, so the pointer stays on the same moment
            this._canvas.remove_transition('translation-x');
            const w = Math.floor(this._graph.get_width());
            if (w > 1)
                this._graphWidth = w;
            // Returning to the chart: drop process-focus overlay so the pinned system slice shows
            if (this._processFocusName)
                this.clearProcessFocus();
            // Keep a pinned slice; otherwise clear until a valid point is hovered
            if (!this._pinned)
                this._setGapScrub(true);
            return Clutter.EVENT_PROPAGATE;
        });
        this._graph.connect('motion-event', (_actor, event) => {
            this._hovering = true;
            // While pinned, playhead stays locked until click toggles pin off
            if (!this._pinned)
                this._onMotion(event);
            return Clutter.EVENT_PROPAGATE;
        });
        this._graph.connect('button-press-event', (_actor, event) => {
            return this._onButtonPress(event);
        });
        this._graph.connect('leave-event', () => {
            this._hovering = false;
            if (this._pinned) {
                if (this._seriesDirty && !this._processFocusName)
                    this._applySeriesSamples();
                this.emit('scrub-view-changed');
                return Clutter.EVENT_PROPAGATE;
            }
            // Clear playhead; process list goes empty until hover/click again
            this._scrubIndex = -1;
            this._lastPlayX = -1;
            this.emit('scrub', -1);
            this.emit('scrub-view-changed');
            this._updatePlayhead();
            if (this._seriesDirty || this._scrolls())
                this._applySeriesSamples();
            return Clutter.EVENT_PROPAGATE;
        });

        for (const { setting } of METRICS)
            this._settings.connectObject(`changed::${setting}`, this._syncTabs.bind(this), this);
        for (const key of ['history-duration', 'update-time'])
            this._settings.connectObject(`changed::${key}`, this._syncRanges.bind(this), this);
        this._syncRanges();
        this._syncTabs();
    }

    /** Offer the shorter views that make sense for the current history length and interval. */
    _syncRanges() {
        const full = this._values.getHistoryDurationSeconds();
        const shortest = this._settings.get_int('update-time') * MIN_RANGE_READINGS;
        const ranges = SHORT_RANGES.filter(range => range < full && range >= shortest);

        this._ranges.destroy_all_children();
        this._rangeButtons.clear();
        for (const range of [...ranges, 0]) {
            const button = new St.Button({
                style_class: 'vitals-history-range',
                label: this._values.formatDuration(range || full),
                can_focus: false,
            });
            button.connect('clicked', () => this._setRange(range));
            this._ranges.add_child(button);
            this._rangeButtons.set(range, button);
        }
        this._ranges.visible = ranges.length > 0 && this._isMetricEnabled(this._metricMeta());
        this._setRange(ranges.includes(this._range) ? this._range : 0);
    }

    _setRange(range) {
        this._range = range;
        for (const [key, button] of this._rangeButtons)
            button.checked = key === range;
        this.unpin();
        this._applySeriesSamples();
        this.emit('scrub-view-changed');
    }

    _rangeSeconds() {
        return this._range || this._values.getHistoryDurationSeconds();
    }

    /** Whether the chart moves far enough per update for scrolling to be visible. */
    _scrolls() {
        const pixels = this._settings.get_int('update-time') / this._secondsPerPixel();
        return pixels >= 1 && St.Settings.get().enable_animations;
    }

    /** How far the canvas has scrolled, in pixels. */
    _scrollOffset() {
        return -this._canvas.translation_x;
    }

    _isMetricEnabled(metric) {
        return this._settings.get_boolean(metric.setting);
    }

    _syncTabs() {
        for (const metric of METRICS)
            this._tabButtons[metric.id].visible = this._isMetricEnabled(metric);

        const enabled = METRICS.filter(metric => this._isMetricEnabled(metric));
        this._tabs.visible = enabled.length > 0;
        this._graphCard.visible = enabled.length > 0;
        this._ranges.visible = enabled.length > 0 && this._rangeButtons.size > 1;

        // Keep the selected tab while it exists
        const current = this._metricMeta();
        if (!enabled.includes(current))
            this.unpin();
        this._setMetric((enabled.includes(current) ? current : enabled[0] ?? current).id);
    }

    isHovering() {
        return this._hovering;
    }

    isPinned() {
        return this._pinned;
    }

    getMetric() {
        return this._metric;
    }

    unpin() {
        if (!this._pinned)
            return;
        this._setPinned(false);
        if (!this._hovering)
            this._clearScrub();
        else
            this.emit('scrub-view-changed');
    }

    _setPinned(pinned) {
        pinned = !!pinned;
        if (this._pinned === pinned)
            return;
        this._pinned = pinned;
        if (pinned && this._scrubIndex >= 0 && this._samples[this._scrubIndex])
            this._pinnedTime = this._samples[this._scrubIndex].t;
        if (!pinned) {
            this._pinnedTime = -1;
            this.clearProcessFocus();
        }
        this.emit('scrub-view-changed');
        this._updatePlayhead();
    }

    _updatePlayhead() {
        const shown = this._scrubIndex >= 0 && this._lastPlayX >= 0 && this._lastPlayX <= this._plotWidth();
        this._playhead.opacity = shown ? 255 : 0;
        if (!shown)
            return;
        if (this._pinned)
            this._playhead.add_style_class_name('pinned');
        else
            this._playhead.remove_style_class_name('pinned');
        this._playhead.translation_x = Math.min(this._lastPlayX, this._plotWidth() - 2);
    }

    setProcessFocusSeries(processName, series) {
        this._processFocusName = processName || null;
        if (!this._processFocusName) {
            this._applySeriesSamples();
            return;
        }
        const keepT = this._scrubIndex >= 0 && this._samples[this._scrubIndex]
            ? this._samples[this._scrubIndex].t
            : this._pinnedTime;
        this._samples = Array.isArray(series) ? series : [];
        this._lines = [{ key: this._metricMeta().key, label: '', samples: this._samples }];
        this._rebuildLine();
        if (keepT >= 0)
            this._scrubToTime(keepT, false);
        this.emit('scrub-view-changed');
    }

    clearProcessFocus() {
        if (!this._processFocusName)
            return;
        this._processFocusName = null;
        const keepT = this._pinnedTime >= 0
            ? this._pinnedTime
            : (this._scrubIndex >= 0 && this._samples[this._scrubIndex] ? this._samples[this._scrubIndex].t : -1);
        this._applySeriesSamples();
        // Applying newer samples may have released a pin that scrolled out of the window
        if (keepT >= 0 && (this._pinned || this._hovering))
            this._scrubToTime(keepT, true);
        this.emit('scrub-view-changed');
    }

    _scrubToTime(unixSeconds, emitScrub) {
        const index = nearestIndex(this._samples, unixSeconds);
        const sample = this._samples[index];
        this._scrubIndex = index;
        this._lastPlayX = sample ? Math.round(this._xForTime(sample.t) - this._scrollOffset()) : -1;
        this._updatePlayhead();
        if (emitScrub && sample)
            this.emit('scrub', sample.t);
    }

    // Position on the canvas, before scrolling
    _xForTime(t) {
        return PLOT_PAD_X + (t - this._tMin) / this._secondsPerPixel();
    }

    _secondsPerPixel() {
        return (this._tMax - this._tMin) / Math.max(1, this._plotWidth() - 2 * PLOT_PAD_X);
    }

    _onButtonPress(event) {
        const button = event.get_button();
        if (button !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;

        this._hovering = true;

        // Click toggles pin: locked playhead until clicked again
        if (this._pinned) {
            this._setPinned(false);
            this._onMotion(event);
            return Clutter.EVENT_STOP;
        }

        this._onMotion(event);
        if (this._scrubIndex < 0 || !this._samples[this._scrubIndex] ||
            this._samples[this._scrubIndex].v === null)
            return Clutter.EVENT_STOP;

        this._setPinned(true);
        return Clutter.EVENT_STOP;
    }

    _setGapScrub(force = false) {
        // While pinned, ignore edge/gap clears so leaving the plot doesn't wipe the list
        if (this._pinned && !force)
            return;
        const alreadyGap = this._scrubIndex < 0 && this._lastPlayX < 0;
        if (alreadyGap && !force)
            return;
        this._scrubIndex = -1;
        this._lastPlayX = -1;
        this.emit('scrub', -1);
        this.emit('scrub-view-changed');
        this._updatePlayhead();
    }

    _clearScrub() {
        if (this._pinned)
            return;
        this._scrubIndex = -1;
        this._lastPlayX = -1;
        this.emit('scrub', -1);
        this.emit('scrub-view-changed');
        this._updatePlayhead();
    }

    _onGraphAllocationChanged() {
        // Ignore allocation churn while hovering — menu width is frozen for the
        // hover session so the plot must not resync/rebuild under the cursor.
        if (this._hovering)
            return;
        const w = Math.floor(this._graph.get_width());
        if (w < 2 || w === this._graphWidth)
            return;
        this._graphWidth = w;
        this._rebuildLine();
        if (this._pinned)
            this._scrubToTime(this._pinnedTime, false);
    }

    _plotWidth() {
        return Math.max(1, this._graphWidth);
    }

    _localXFromEvent(event) {
        const [stageX] = event.get_coords();
        // Map stage pixels into actor allocation space (correct under fractional scaling)
        const [ax] = this._graph.get_transformed_position();
        const [aw] = this._graph.get_transformed_size();
        const width = Math.max(1, this._graph.get_width());
        const scaleX = Math.max(1e-6, aw / width);
        return (stageX - ax) / scaleX;
    }

    activate(_event) {
    }

    _metricMeta() {
        return METRICS.find(m => m.id === this._metric) || METRICS[0];
    }

    _scrubValueText(meta, scrubSample) {
        if (this._processFocusName)
            return `${this._processFocusName}  ${this._values.formatSeriesValue(meta.key, scrubSample.v)}`;

        const values = this._lines.map(({ key, label, samples }, i) => {
            const sample = i === 0 ? scrubSample : samples[nearestIndex(samples, scrubSample.t)];
            const text = this._values.formatSeriesValue(key, sample?.v);
            return label ? `${label} ${text}` : text;
        });
        return `${_(meta.label)}  ${values.join('  ')}`;
    }

    getScrubView() {
        const meta = this._metricMeta();
        const scrubbing = this._scrubIndex >= 0 &&
            this._samples[this._scrubIndex] &&
            this._samples[this._scrubIndex].v !== null;
        const scrubSample = scrubbing ? this._samples[this._scrubIndex] : null;

        // Empty until hovering a point or freezing one with a click
        if (!scrubbing) {
            return {
                timeText: '',
                valueText: '',
                items: [{
                    kind: 'empty',
                    name: this._isMetricEnabled(meta) ? _('Hover or click the chart to inspect processes') : '',
                    value: '',
                }],
                pinned: false,
                scrubbing: false,
            };
        }

        const items = [];
        if (this._metric === 'gpu') {
            items.push({ kind: 'empty', name: _('No per-process data for this metric'), value: '' });
        } else {
            const list = this._processListFor(this._metric, this._lastProcessSample);
            if (!this._lastProcessSample) {
                items.push({ kind: 'empty', name: _('No process data for this time'), value: '' });
            } else if (!list.length) {
                items.push({ kind: 'empty', name: _('No activity'), value: '' });
            } else {
                for (const proc of list.slice(0, SCRUB_PROC_LIMIT)) {
                    items.push({
                        kind: 'proc',
                        procName: proc.name,
                        name: proc.count > 1 ? `${proc.name} ×${proc.count}` : proc.name,
                        value: this._formatProcValueFor(this._metric, proc),
                        focused: this._processFocusName === proc.name,
                    });
                }
            }
        }

        let timeText = this._values.formatClock(scrubSample.t);
        if (this._pinned)
            timeText = `${timeText}  ·  ${_('pinned — click chart to unpin')}`;

        const valueText = this._scrubValueText(meta, scrubSample);

        return {
            timeText,
            valueText,
            items,
            pinned: this._pinned,
            scrubbing: true,
        };
    }

    _setMetric(id) {
        this._metric = id;
        for (const metric of METRICS)
            this._tabButtons[metric.id].checked = (metric.id === id);
        this.clearProcessFocus();
        this._applySeriesSamples();
        if (this._scrubIndex >= 0)
            this.emit('scrub', this._samples[this._scrubIndex]?.t ?? -1);
        this.emit('scrub-view-changed');
    }

    /** Pick up newly recorded points. */
    refresh() {
        // Freeze the drawn line while hovering or while showing a process focus series
        if (this._hovering || this._processFocusName) {
            this._seriesDirty = true;
            return;
        }

        this._applySeriesSamples();
    }

    _applySeriesSamples() {
        this._seriesDirty = false;
        if (this._processFocusName)
            return;
        this._lines = this._values.getMetricLines(this._metric);
        this._samples = this._lines[0]?.samples ?? [];

        // A fixed window keeps the time scale constant while history fills up
        this._tMax = Date.now() / 1000;
        this._tMin = this._tMax - this._rangeSeconds();
        const scrolls = this._scrolls();
        const delay = scrolls ? this._settings.get_int('update-time') + SCROLL_SLACK_SECONDS : 0;
        this._tMax -= delay;
        this._tMin -= delay;
        this._scroll(delay);
        this._rebuildLine();
        this._updateStatus();

        if (!this._pinned)
            return;
        if (this._pinnedTime < this._tMin)
            this.unpin();
        else
            this._scrubToTime(this._pinnedTime, false);
    }

    /** Slide the canvas at the speed of time until its newest reading reaches the edge. */
    _scroll(seconds) {
        const pixels = seconds / this._secondsPerPixel();
        this._canvas.remove_transition('translation-x');
        this._canvas.translation_x = 0;
        this._graph.overhang = Math.ceil(pixels);
        if (seconds > 0 && !this._pinned && this._canvas.mapped) {
            this._canvas.ease({
                translation_x: -pixels,
                duration: seconds * 1000,
                mode: Clutter.AnimationMode.LINEAR,
            });
        }
    }

    _updateStatus() {
        let text = '';
        if (!this._isMetricEnabled(this._metricMeta()))
            text = _('No history sections are turned on');
        else if (this._samples.length < 2)
            text = _('Collecting history…');
        this._status.text = text;
        this._status.visible = text !== '';
    }

    setProcessSample(sample) {
        this._lastProcessSample = sample || null;
    }

    _processListFor(metricId, sample) {
        if (!sample)
            return [];
        if (metricId === 'memory')
            return sample.topMemory || [];
        if (metricId === 'network')
            return sample.topNetwork || [];
        return sample.topCpu || [];
    }

    _formatProcValueFor(metricId, proc) {
        if (metricId === 'memory') {
            const mib = (proc.rss || 0) / (1024 * 1024);
            const pct = Math.max(0, Math.round((proc.mem || 0) * 1000) / 10);
            return `${mib >= 10 ? Math.round(mib) : mib.toFixed(1)} MiB · ${pct}%`;
        }
        if (metricId === 'network')
            return this._formatBytesPerSec(proc.net);
        const pct = Math.max(0, Math.round((proc.cpu || 0) * 1000) / 10);
        return `${pct}%`;
    }

    _formatBytesPerSec(bytesPerSec) {
        const n = Math.max(0, bytesPerSec || 0);
        if (n < 1024)
            return `${Math.round(n)} B/s`;
        if (n < 1024 * 1024)
            return `${(n / 1024).toFixed(n >= 10 * 1024 ? 0 : 1)} KB/s`;
        return `${(n / (1024 * 1024)).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1)} MB/s`;
    }

    _onMotion(event) {
        if (this._pinned)
            return;
        if (this._samples.length < 2) {
            this._setGapScrub();
            return;
        }

        const localX = this._localXFromEvent(event);
        const graphW = this._plotWidth();
        if (localX < 0 || localX > graphW) {
            this._setGapScrub();
            return;
        }

        const secondsPerPixel = this._secondsPerPixel();
        const t = this._tMin + (localX + this._scrollOffset() - PLOT_PAD_X) * secondsPerPixel;
        const index = nearestIndex(this._samples, t);
        const sample = this._samples[index];
        // Between two samples the nearest one always counts. Next to a gap it must be close.
        const before = lastIndexBefore(this._samples, t);
        const onLine = [before, before + 1].every(i => this._samples[i] && this._samples[i].v !== null);
        const tolerance = Math.max(secondsPerPixel * 3, this._settings.get_int('update-time') * 1.5);
        if (!sample || (!onLine && Math.abs(sample.t - t) > tolerance)) {
            this._setGapScrub();
            return;
        }

        const playX = Math.round(localX);
        const indexChanged = this._scrubIndex !== index;
        this._scrubIndex = index;
        this._lastPlayX = playX;
        this._updatePlayhead();
        if (!indexChanged)
            return;
        // Drive process lookup + force a view refresh for header/rows
        this.emit('scrub', sample.t);
        this.emit('scrub-view-changed');
    }

    _rebuildLine() {
        this._computePlotLines();
        this._canvas.queue_repaint();
    }

    /** Value at the top of the chart; the bottom is always zero. */
    _valueScale() {
        if (!this._metricMeta().autoScale)
            return 1;
        let max = MIN_RATE_SCALE;
        for (const { samples } of this._lines) {
            for (const { t, v } of samples) {
                if (v > max && t >= this._tMin)
                    max = v;
            }
        }
        return niceCeil(max);
    }

    _computePlotLines() {
        const scale = this._valueScale();
        this._plotLines = this._lines.map(({ samples }) => this._plotSegments(samples, scale));
    }

    /**
     * Turn samples into runs of points, split at visible gaps. Samples that share a pixel become
     * one point, so no two points have the same x. It is always the highest one: a spike must
     * never be hidden, not even while its pixel is still filling up.
     */
    _plotSegments(samples, scale) {
        // Slots are fixed in time, so the drawn shape does not change as the chart moves
        const slotSeconds = this._secondsPerPixel();
        const segments = [];
        let points = [];
        let slot = null; // { index, peak }
        let gap = false;
        let lastTime = -Infinity;
        // One reading beyond the left edge, so the line does not start inside the chart
        const first = Math.max(0, lastIndexBefore(samples, this._tMin));

        const endSlot = () => {
            if (!slot)
                return;
            const norm = Math.min(1, Math.max(0, slot.peak / scale));
            points.push({
                x: this._xForTime((slot.index + 0.5) * slotSeconds),
                y: PLOT_TOP + (1 - norm) * PLOT_HEIGHT,
            });
            slot = null;
        };
        const endSegment = () => {
            if (points.length)
                segments.push(points);
            points = [];
        };

        for (let i = first; i < samples.length; i++) {
            const { t, v } = samples[i];
            if (v === null) {
                gap = true;
                continue;
            }
            if (gap && t - lastTime > MAX_JOINED_GAP * slotSeconds) {
                endSlot();
                endSegment();
            }
            gap = false;
            lastTime = t;
            const index = Math.floor(t / slotSeconds);
            if (slot?.index !== index) {
                endSlot();
                slot = { index, peak: v };
            }
            slot.peak = Math.max(slot.peak, v);
        }
        endSlot();
        endSegment();
        return segments;
    }

    _tracePoints(cr, points) {
        cr.moveTo(points[0].x, points[0].y);
        // A lone point still gets a dot from the round line cap
        if (points.length === 1)
            cr.lineTo(points[0].x, points[0].y);
        for (let i = 1; i < points.length; i++)
            cr.lineTo(points[i].x, points[i].y);
    }

    /** Color by height, matching colorForNorm() at every value. */
    _valueGradient(alpha = null) {
        const gradient = new Cairo.LinearGradient(0, PLOT_TOP, 0, PLOT_TOP + PLOT_HEIGHT);
        for (const [offset, norm] of [[0, 1], [1, 0]]) {
            const c = colorForNorm(norm);
            gradient.addColorStopRGBA(offset, c.r, c.g, c.b, alpha ?? c.a);
        }
        return gradient;
    }

    _onRepaint(area) {
        const cr = area.get_context();
        try {
            cr.setOperator(Cairo.Operator.CLEAR);
            cr.paint();
            cr.setOperator(Cairo.Operator.OVER);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setLineJoin(Cairo.LineJoin.ROUND);

            const [primary = [], ...extras] = this._plotLines;

            cr.setLineWidth(EXTRA_LINE_WIDTH);
            extras.forEach((segments, i) => {
                const [r, g, b] = EXTRA_LINE_COLORS[i % EXTRA_LINE_COLORS.length];
                cr.setSourceRGBA(r, g, b, 0.85);
                for (const points of segments)
                    this._tracePoints(cr, points);
                cr.stroke();
            });

            const baselineY = GRAPH_HEIGHT - PLOT_PAD_Y / 2;
            cr.setSource(this._valueGradient(0.12));
            for (const points of primary) {
                this._tracePoints(cr, points);
                cr.lineTo(points[points.length - 1].x, baselineY);
                cr.lineTo(points[0].x, baselineY);
                cr.closePath();
            }
            cr.fill();

            cr.setLineWidth(LINE_WIDTH);
            cr.setSource(this._valueGradient());
            for (const points of primary)
                this._tracePoints(cr, points);
            cr.stroke();
        } finally {
            cr.$dispose();
        }
    }
});
