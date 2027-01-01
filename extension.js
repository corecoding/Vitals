import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St'

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Util from 'resource:///org/gnome/shell/misc/util.js';

import * as Sensors from './sensors.js';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import * as Values from './values.js';
import * as MenuItem from './menuItem.js';
import * as HistoryChart from './historyChart.js';
import * as ProcessSampler from './processSampler.js';
import * as SensorCatalog from './helpers/catalog.js';
import { PanelIndicator, defaultPanelLabel, pinnedSensors, setSensorPinned } from './helpers/pinned.js';
import { upgradeSettings } from './helpers/upgrade.js';

// Limits what a crash can lose; disable() and Shell shutdown always save
const HISTORY_SAVE_INTERVAL_MS = 60 * 1000;

let vitalsMenu;

var VitalsMenuButton = GObject.registerClass({
    GTypeName: 'VitalsMenuButton',
}, class VitalsMenuButton extends PanelMenu.Button {
    _init(extensionObject) {
        super._init(Clutter.ActorAlign.FILL);

        this._extensionObject = extensionObject;
        this._settings = extensionObject.getSettings();

        this._sensorIcons = SensorCatalog.sensorCatalog;

        // list with the prefixes for the according themes, the index of each
        // item must match the index on the combo box
        this._sensorsIconPathPrefix = ['/icons/original/', '/icons/gnome/'];

        this._sensorMenuItems = {};
        this._hotLabels = {};
        this._hotItems = {};
        this._groups = {};
        this._widths = {};
        this._numGpus = 1;
        this._newGpuDetected = false;
        this._newGpuDetectedCount = 0;
        this._last_query = new Date().getTime();

        this._sensors = new Sensors.Sensors(this._settings, this._sensorIcons, _);
        this._values = new Values.Values(this._settings, this._sensorIcons);
        this._values.setTimePointCallback(this._queueHistoryRefresh.bind(this));
        this._processSampler = new ProcessSampler.ProcessSampler(this._settings);
        this._historyChartItem = null;
        this._modeTabsItem = null;
        this._modeTabsSeparator = null;
        this._modeLiveButton = null;
        this._modeHistoryButton = null;
        this._menuMode = this._getSavedMenuMode(); // 'live' | 'history'
        this._scrubMenuActive = false;
        this._scrubMenuItems = [];
        this._scrubProcRows = [];
        this._scrubProcLeaveId = 0;
        this._historyResizeId = 0;
        this._historyRefreshId = 0;
        this._lastHistorySave = Date.now();
        this._focusedScrubProc = null;
        this._groupVisibilityBeforeHistory = null;
        this._menuLockWidth = 0;
        this._timeSeriesLoaded = false;
        this._menuLayout = new St.BoxLayout({
            clip_to_allocation: true,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: true,
            x_expand: true,
            style_class: 'vitals-panel-menu'
        });

        this._drawMenu();
        this.add_child(this._menuLayout);
        this._refreshTimeoutId = null;

        this._connectSettingsSignals();

        // Logging out ends the Shell without calling disable(). Not connectObject(): the Shell
        // destroys its widgets first, which would drop a handler tied to this one.
        this._shutdownId = global.connect('shutdown', this._saveHistory.bind(this));

        this._initializeMenu();
        this._syncHistoryChartFeature();

        // start off with fresh sensors
        this._querySensors();

        // start monitoring sensors
        this._initializeTimer();
    }

    _connectSettingsSignals() {
        this._settings.connectObject(
            'changed::update-time', this._initializeTimer.bind(this),
            'changed::position-in-panel', this._positionInPanelChanged.bind(this),
            'changed::menu-centered', this._positionInPanelChanged.bind(this),
            'changed::hot-sensors', this._syncHotItems.bind(this),
            'changed::storage-path', this._storagePathChanged.bind(this),
            this);

        let settings = [ 'use-higher-precision', 'alphabetize', 'hide-zeros',
                         'fixed-widths', 'unit', 'icon-style', 'panel-indicator', 'panel-text-labels',
                         'memory-measurement', 'include-public-ip', 'network-public-ip-interval',
                         'network-public-ip-show-flag', 'network-public-ip-provider', 'network-speed-format', 'network-speed-unit', 'storage-measurement',
                         'include-static-info', 'include-processor-cores', 'include-static-gpu-info' ];

        for (let setting of settings)
            this._settings.connectObject('changed::' + setting, this._redrawMenu.bind(this), this);

        // core temperatures are filtered at hwmon discovery, so a soft redraw is not enough
        this._settings.connectObject('changed::include-temperature-cores', () => {
            this._sensors.rediscoverHardwareMonitors();
            this._redrawMenu();
        }, this);

        for (let setting of SensorCatalog.colorSettingsKeys())
            this._settings.connectObject('changed::' + setting, this._thresholdColorsChanged.bind(this), this);

        for (let sensor in this._sensorIcons)
            this._settings.connectObject('changed::show-' + sensor, this._showHideSensorsChanged.bind(this), this);

        this._settings.connectObject(
            'changed::show-history-chart', this._syncHistoryChartFeature.bind(this),
            'changed::history-duration', () => {
                if (this._settings.get_boolean('show-history-chart'))
                    this._refreshHistoryChart();
            },
            this);
    }

    _historyChartEnabled() {
        return this._settings.get_boolean('show-history-chart');
    }

    _syncHistoryChartFeature() {
        const enabled = this._historyChartEnabled();
        this._values.setRecordHistoryChart(enabled);
        this._processSampler.setEnabled(enabled);

        if (enabled) {
            if (!this._timeSeriesLoaded) {
                this._values.loadTimeSeries();
                this._processSampler.load();
                this._timeSeriesLoaded = true;
            }
            this._ensureModeTabs();
            this._ensureHistoryChart();
            this._setMenuMode(this._getSavedMenuMode(), false, true);
            this._refreshHistoryChart();
        } else {
            this._setMenuMode('live', false, true);
            this._removeHistoryChart();
            this._removeModeTabs();
            this._values.clearTimeSeries();
            this._processSampler.discard();
            this._timeSeriesLoaded = false;
        }
    }

    _getSavedMenuMode() {
        try {
            const mode = this._settings.get_string('menu-mode');
            return mode === 'history' ? 'history' : 'live';
        } catch (e) {
            return 'live';
        }
    }

    _ensureModeTabs() {
        if (this._modeTabsItem)
            return;

        this._modeTabsItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'vitals-menu-mode-tabs-item',
        });
        this._modeTabsItem.setOrnament(PopupMenu.Ornament.HIDDEN);
        const box = new St.BoxLayout({
            style_class: 'vitals-menu-mode-tabs',
            x_expand: true,
        });
        this._modeLiveButton = new St.Button({
            style_class: 'vitals-menu-mode-tab',
            label: _('Live'),
            // Manage checked ourselves so re-clicks do not toggle off / flicker
            toggle_mode: false,
            can_focus: false,
            x_expand: true,
        });
        this._modeHistoryButton = new St.Button({
            style_class: 'vitals-menu-mode-tab',
            label: _('History'),
            toggle_mode: false,
            can_focus: false,
            x_expand: true,
        });
        this._modeLiveButton.connect('clicked', () => this._setMenuMode('live'));
        this._modeHistoryButton.connect('clicked', () => this._setMenuMode('history'));
        box.add_child(this._modeLiveButton);
        box.add_child(this._modeHistoryButton);
        this._modeTabsItem.add_child(box);
        this.menu.addMenuItem(this._modeTabsItem, 0);

        // Always-visible rule under Live/History (must not be tied to chart visibility)
        this._modeTabsSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this._modeTabsSeparator, 1);

        this._updateModeTabStyles(this._menuMode);
    }

    _removeModeTabs() {
        if (this._modeTabsSeparator) {
            this._modeTabsSeparator.destroy();
            this._modeTabsSeparator = null;
        }
        if (this._modeTabsItem) {
            this._modeTabsItem.destroy();
            this._modeTabsItem = null;
            this._modeLiveButton = null;
            this._modeHistoryButton = null;
        }
        // Keep last preferred mode in settings; only reset UI state
        this._menuMode = 'live';
    }

    _updateModeTabStyles(mode) {
        const live = mode === 'live';
        if (this._modeLiveButton) {
            this._modeLiveButton.checked = live;
            if (live)
                this._modeLiveButton.add_style_class_name('selected');
            else
                this._modeLiveButton.remove_style_class_name('selected');
        }
        if (this._modeHistoryButton) {
            this._modeHistoryButton.checked = !live;
            if (!live)
                this._modeHistoryButton.add_style_class_name('selected');
            else
                this._modeHistoryButton.remove_style_class_name('selected');
        }
    }

    _persistMenuMode() {
        if (!this._historyChartEnabled())
            return;
        try {
            this._settings.set_string('menu-mode', this._menuMode);
        } catch (e) {
            // schema may be stale until recompiled / extension reloaded
        }
    }

    _setMenuMode(mode, persist = true, force = false) {
        const next = mode === 'history' ? 'history' : 'live';
        if (!force && next === this._menuMode) {
            this._updateModeTabStyles(next);
            return;
        }

        this._menuMode = next;
        this._updateModeTabStyles(next);

        if (persist)
            this._persistMenuMode();

        if (next === 'history' && this._historyChartEnabled()) {
            this._showHistoryMode();
        } else {
            this._showLiveMode();
        }
    }

    _showLiveMode() {
        if (this._historyChartItem) {
            this._historyChartItem.unpin();
            this._historyChartItem.visible = false;
        }
        // Keep _modeTabsSeparator visible — that is the rule under Live/History

        this._clearScrubMenuItems();
        this._scrubMenuActive = false;

        if (this._groupVisibilityBeforeHistory) {
            for (const key in this._groups) {
                if (this._groupVisibilityBeforeHistory[key])
                    this._groups[key].actor.show();
            }
            this._groupVisibilityBeforeHistory = null;
        } else {
            // Restore from settings when we never captured history-mode visibility
            for (const key in this._groups) {
                const option = key.startsWith('gpu#') ? 'gpu' : key;
                if (this._settings.get_boolean('show-' + option))
                    this._groups[key].actor.show();
            }
        }
        this._lockMenuWidth();
    }

    _showHistoryMode() {
        if (!this._historyChartItem)
            this._ensureHistoryChart();

        if (!this._groupVisibilityBeforeHistory) {
            this._groupVisibilityBeforeHistory = {};
            for (const key in this._groups) {
                const group = this._groups[key];
                this._groupVisibilityBeforeHistory[key] = group.actor.visible;
                if (group.menu && group.menu.isOpen)
                    group.setSubmenuShown(false);
                group.actor.hide();
            }
        } else {
            for (const key in this._groups) {
                const group = this._groups[key];
                if (group.menu && group.menu.isOpen)
                    group.setSubmenuShown(false);
                group.actor.hide();
            }
        }

        if (this._historyChartItem)
            this._historyChartItem.visible = true;

        this._scrubMenuActive = true;
        this._ensureScrubMenuItems();
        this._refreshHistoryChart();
        this._refreshScrubProcessMenu();
        // Live mode may have locked a narrow width — expand to fit the chart
        this._resizeMenuForHistory();
    }

    _resizeMenuForHistory() {
        const box = this.menu && this.menu.box;
        if (!box)
            return;

        // Clear the Live-era fixed width so preferred size can grow
        box.set_width(-1);
        this._menuLockWidth = 0;

        const apply = () => {
            if (this._menuMode !== 'history')
                return;
            const menuBox = this.menu && this.menu.box;
            if (!menuBox)
                return;

            // Chart CSS min-width is 280px; include padding/chrome
            let needed = 320;
            try {
                const pref = menuBox.get_preferred_width(-1);
                needed = Math.max(needed, Math.ceil(pref[0]), Math.ceil(pref[1]));
            } catch (e) {
                // keep floor
            }
            if (this._historyChartItem) {
                try {
                    const cpref = this._historyChartItem.get_preferred_width(-1);
                    needed = Math.max(needed, Math.ceil(cpref[1]) + 32);
                } catch (e) {
                    // keep floor
                }
            }

            this._menuLockWidth = needed;
            menuBox.set_width(needed);
        };

        // Apply after the newly visible chart has a chance to allocate, then once more
        // when the process rows and chart have laid out
        this._cancelHistoryResize();
        let passes = 2;
        this._historyResizeId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            apply();
            if (--passes > 0)
                return GLib.SOURCE_CONTINUE;
            this._historyResizeId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelHistoryResize() {
        if (this._historyResizeId) {
            GLib.source_remove(this._historyResizeId);
            this._historyResizeId = 0;
        }
    }

    _ensureHistoryChart() {
        if (this._historyChartItem)
            return;

        this._historyChartItem = new HistoryChart.HistoryChartMenuItem(this._values, this._settings);
        // 'scrub-view-changed' always follows 'scrub', so only that one updates the rows
        this._historyChartItem.connectObject('scrub', (_item, unixSeconds) => {
            const sample = unixSeconds < 0 ? null : this._processSampler.getNearest(unixSeconds);
            this._historyChartItem.setProcessSample(sample);
        }, this);
        this._historyChartItem.connectObject('scrub-view-changed',
            this._refreshScrubProcessMenu.bind(this), this);

        // After Live/History mode tabs + their separator when present
        const chartIndex = this._modeTabsItem ? 2 : 0;
        this.menu.addMenuItem(this._historyChartItem, chartIndex);
        this._historyChartItem.visible = false;
    }

    _removeHistoryChart() {
        this._cancelHistoryResize();
        this._cancelHistoryRefresh();
        if (this._historyChartItem) {
            this._historyChartItem.unpin();
            this._historyChartItem.disconnectObject(this);
            this._historyChartItem.destroy();
            this._historyChartItem = null;
        }
        this._clearScrubMenuItems();
        this._scrubMenuActive = false;
        if (this._groupVisibilityBeforeHistory) {
            for (const key in this._groups) {
                if (this._groupVisibilityBeforeHistory[key])
                    this._groups[key].actor.show();
            }
            this._groupVisibilityBeforeHistory = null;
        }
    }

    _scrubMenuInsertIndex() {
        // After mode tabs + tabs separator + history chart
        let index = 0;
        if (this._modeTabsItem)
            index++;
        if (this._modeTabsSeparator)
            index++;
        if (this._historyChartItem)
            index++;
        return index;
    }

    _ensureScrubMenuItems() {
        if (this._scrubMenuItems.length)
            return;

        let position = this._scrubMenuInsertIndex();

        // Always reserve 10 process rows so History menu height stays stable
        this._scrubProcRows = [];
        for (let i = 0; i < 10; i++) {
            const item = new PopupMenu.PopupBaseMenuItem({
                reactive: true,
                can_focus: false,
                style_class: 'vitals-history-scrub-proc',
            });
            item.setOrnament(PopupMenu.Ornament.HIDDEN);
            const name = new St.Label({
                text: ' ',
                x_expand: true,
                style_class: 'vitals-history-scrub-proc-name',
            });
            name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            const value = new St.Label({
                text: ' ',
                style_class: 'vitals-history-scrub-proc-value',
            });
            // Long names give way to the value
            value.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            item.add_child(name);
            item.add_child(value);
            item._nameLabel = name;
            item._valueLabel = value;
            item._procName = null;
            item._rowState = null;
            item.connectObject('enter-event', () => {
                this._onScrubProcEnter(item);
                return Clutter.EVENT_PROPAGATE;
            }, this);
            item.connectObject('leave-event', () => {
                this._onScrubProcLeave(item);
                return Clutter.EVENT_PROPAGATE;
            }, this);
            // Keep the menu open — these rows are for hover focus, not navigation
            item.connectObject('button-release-event', () => {
                return Clutter.EVENT_STOP;
            }, this);
            this.menu.addMenuItem(item, position++);
            this._scrubMenuItems.push(item);
            this._scrubProcRows.push(item);
            item.show();
        }
    }

    _onScrubProcEnter(item) {
        if (!this._historyChartItem || !this._historyChartItem.isPinned())
            return;
        const procName = item._procName;
        if (!procName)
            return;
        if (this._scrubProcLeaveId) {
            GLib.source_remove(this._scrubProcLeaveId);
            this._scrubProcLeaveId = 0;
        }
        const metric = this._historyChartItem.getMetric();
        const series = this._processSampler.getProcessSeries(procName, metric);
        this._historyChartItem.setProcessFocusSeries(procName, series);
        for (const row of this._scrubProcRows)
            row.remove_style_class_name('vitals-history-scrub-proc-focused');
        item.add_style_class_name('vitals-history-scrub-proc-focused');
        this._focusedScrubProc = item;
    }

    _onScrubProcLeave(item) {
        if (this._focusedScrubProc === item)
            this._focusedScrubProc = null;
        item.remove_style_class_name('vitals-history-scrub-proc-focused');
        if (!this._historyChartItem)
            return;
        // Defer clear so moving between rows doesn't flash back to the system series
        if (this._scrubProcLeaveId) {
            GLib.source_remove(this._scrubProcLeaveId);
            this._scrubProcLeaveId = 0;
        }
        this._scrubProcLeaveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
            this._scrubProcLeaveId = 0;
            if (!this._historyChartItem)
                return GLib.SOURCE_REMOVE;
            if (!this._focusedScrubProc)
                this._historyChartItem.clearProcessFocus();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearScrubMenuItems() {
        if (this._scrubProcLeaveId) {
            GLib.source_remove(this._scrubProcLeaveId);
            this._scrubProcLeaveId = 0;
        }
        for (const item of this._scrubMenuItems) {
            item.disconnectObject(this);
            item.destroy();
        }
        this._scrubMenuItems = [];
        this._scrubProcRows = [];
    }

    _refreshScrubProcessMenu() {
        if (this._menuMode !== 'history' || !this._historyChartItem)
            return;

        const view = this._historyChartItem.getScrubView();
        if (!view)
            return;

        this._ensureScrubMenuItems();
        const pinned = !!view.pinned;
        const items = view.items || [];
        for (let i = 0; i < this._scrubProcRows.length; i++) {
            const item = this._scrubProcRows[i];
            const row = items[i];
            // Restyling a row forces a relayout, so leave unchanged rows alone
            const state = JSON.stringify([row, pinned]);
            if (item._rowState === state)
                continue;
            item._rowState = state;
            if (!row) {
                item._procName = null;
                item._nameLabel.clutter_text.set_text(' ');
                item._valueLabel.clutter_text.set_text(' ');
                item._valueLabel.style = null;
                item.remove_style_class_name('vitals-history-scrub-section');
                item.remove_style_class_name('vitals-history-scrub-empty');
                item.remove_style_class_name('vitals-history-scrub-proc-focused');
                item.add_style_class_name('vitals-history-scrub-proc');
                item.reactive = false;
                item.show();
                continue;
            }
            item._procName = row.kind === 'proc' ? (row.procName || null) : null;
            item._nameLabel.clutter_text.set_text(row.name || ' ');
            item._valueLabel.clutter_text.set_text(row.value || ' ');
            item._valueLabel.style = row.style || null;
            item.remove_style_class_name('vitals-history-scrub-section');
            item.remove_style_class_name('vitals-history-scrub-empty');
            item.remove_style_class_name('vitals-history-scrub-proc');
            item.remove_style_class_name('vitals-history-scrub-proc-focused');
            const style = row.kind === 'section'
                ? 'vitals-history-scrub-section'
                : row.kind === 'empty'
                    ? 'vitals-history-scrub-empty'
                    : 'vitals-history-scrub-proc';
            item.add_style_class_name(style);
            if (row.focused)
                item.add_style_class_name('vitals-history-scrub-proc-focused');
            // Process-history focus only while a slice is frozen
            item.reactive = pinned && row.kind === 'proc';
            item.show();
        }
    }

    _lockMenuWidth() {
        // Don't resize while interacting with the chart
        if (this._historyChartItem && this._historyChartItem.isHovering())
            return;

        const box = this.menu && this.menu.box;
        if (!box)
            return;

        const needed = Math.ceil(box.get_width());
        if (needed > this._menuLockWidth)
            this._menuLockWidth = needed;
        if (this._menuLockWidth > 0)
            box.set_width(this._menuLockWidth);
    }

    _unlockMenuWidth() {
        this._cancelHistoryResize();
        this._menuLockWidth = 0;
        const box = this.menu && this.menu.box;
        if (box)
            box.set_width(-1);
    }

    _refreshHistoryChart() {
        if (!this._historyChartItem || !this._historyChartEnabled())
            return;
        this._historyChartItem.refresh();
    }

    // Sensor reads of one poll land within a few milliseconds of each other; draw them once
    _queueHistoryRefresh() {
        if (this._historyRefreshId || !this._historyChartItem || !this.menu.isOpen || this._menuMode !== 'history')
            return;
        this._historyRefreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            this._historyRefreshId = 0;
            this._refreshHistoryChart();
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelHistoryRefresh() {
        if (this._historyRefreshId) {
            GLib.source_remove(this._historyRefreshId);
            this._historyRefreshId = 0;
        }
    }

    _thresholdColorsChanged() {
        this._values.resetHistory(this._numGpus);
        this._querySensors();
    }

    // Start the section over, as the new path may not have disk speeds to show.
    _storagePathChanged() {
        for (let key in this._sensorMenuItems) {
            if (!key.startsWith('_storage_')) continue;
            this._sensorMenuItems[key].destroy();
            delete this._sensorMenuItems[key];
        }

        for (let key in this._hotLabels)
            if (key.startsWith('_storage_')) this._hotLabels[key].text = '';

        this._values.resetHistory(this._numGpus);
        this._querySensors();
    }

    _initializeMenu() {
        // display sensor categories
        for (let sensor in this._sensorIcons) {
            // groups associated sensors under accordion menu
            if (sensor in this._groups) continue;

            //handle gpus separately.
            if (sensor === 'gpu') continue;

            this._initializeMenuGroup(sensor, sensor);
        }

        for (let i = 1; i <= this._numGpus; i++)
            this._initializeMenuGroup('gpu#' + i, 'gpu', (this._numGpus > 1 ? ' ' + i : ''));

        // add separator
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        let item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            style_class: 'vitals-menu-button-container'
        });

        let customButtonBox = new St.BoxLayout({
            style_class: 'vitals-button-box',
            clip_to_allocation: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: true,
            x_expand: true
        });

        // custom round refresh button
        let refreshButton = this._createRoundButton('view-refresh-symbolic', _('Refresh'));
        refreshButton.connect('clicked', (self) => {
            // soft reset: clear history without rediscovering hardware (rediscover races
            // _queryGpu when DRM indices are briefly empty and disables the group header)
            this._sensors.resetHistory(false);
            this._values.resetHistory(this._numGpus);

            // make sure timer fires at next full interval
            this._initializeTimer();

            // refresh sensors now
            this._querySensors();
        });
        customButtonBox.add_child(refreshButton);

        // custom round monitor button
        let monitorButton = this._createRoundButton('org.gnome.SystemMonitor-symbolic', _('System Monitor'));
        monitorButton.connect('clicked', (self) => {
            this.menu._getTopMenu().close();
            Util.spawn(this._settings.get_string('monitor-cmd').split(" "));
        });
        customButtonBox.add_child(monitorButton);

        // custom round preferences button
        let prefsButton = this._createRoundButton('preferences-system-symbolic', _('Preferences'));
        prefsButton.connect('clicked', (self) => {
            this.menu._getTopMenu().close();
            this._extensionObject.openPreferences();
        });
        customButtonBox.add_child(prefsButton);

        // now add the buttons to the top bar
        item.actor.add_child(customButtonBox);

        // add buttons
        this.menu.addMenuItem(item);

        // query sensors on menu open
        this.menu.connectObject('open-state-changed', (menu, isMenuOpen) => {
            if (isMenuOpen) {
                // make sure timer fires at next full interval
                this._initializeTimer();

                // refresh sensors now
                this._querySensors();
                if (this._historyChartEnabled()) {
                    // Prefer in-memory mode (updated on click); settings are the cold-start source
                    const mode = this._menuMode === 'history' || this._menuMode === 'live'
                        ? this._menuMode
                        : this._getSavedMenuMode();
                    this._setMenuMode(mode, false, true);
                    this._persistMenuMode();
                    this._refreshHistoryChart();
                    if (this._menuMode === 'history')
                        this._resizeMenuForHistory();
                    else
                        this._lockMenuWidth();
                } else {
                    this._lockMenuWidth();
                }
            } else {
                if (this._historyChartEnabled())
                    this._persistMenuMode();
                if (this._historyChartItem)
                    this._historyChartItem.unpin();
                this._unlockMenuWidth();
            }
        }, this);
    }

    _initializeMenuGroup(groupName, optionName, menuSuffix = '', position = -1) {
        this._groups[groupName] = new PopupMenu.PopupSubMenuMenuItem(_(this._ucFirst(groupName) + menuSuffix), true);
        this._groups[groupName].icon.gicon = Gio.icon_new_for_string(this._sensorIconPath(groupName));

        // hide menu items that user has requested to not include
        if (!this._settings.get_boolean('show-' + optionName))
            this._groups[groupName].actor.hide();

        if (!this._groups[groupName]._statusLabel) {
            this._groups[groupName]._statusLabel = this._defaultLabel();
            this._groups[groupName].actor.insert_child_at_index(this._groups[groupName]._statusLabel, 4);
            this._groups[groupName]._statusLabel.text = _('No Data');
        }

        if(position == -1) this.menu.addMenuItem(this._groups[groupName]);
        else this.menu.addMenuItem(this._groups[groupName], position);
    }

    _createRoundButton(iconName) {
        let button = new St.Button({
            style_class: 'button vitals-button-action'
        });

        button.child = new St.Icon({
            icon_name: iconName
        });

        return button;
    }

    _initializeTimer() {
        this._destroyTimer();

        // used to query sensors and update display
        let update_time = this._settings.get_int('update-time');
        this._refreshTimeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            update_time,
            (self) => {
                // always query sensors (for panel display when hot)
                this._querySensors();
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _createHotItem(key, value, gicon, style) {
        // the placeholder is always an icon, or there would be nothing to click
        let indicator = key == '_default_icon_' ? PanelIndicator.ICON : this._settings.get_int('panel-indicator');
        // Clutter.BoxLayout keeps vertical layout working on Shell 45-51
        let stacked = indicator === PanelIndicator.TEXT_ABOVE || indicator === PanelIndicator.ICON_ABOVE;
        let item = stacked
            ? new St.Widget({
                style_class: 'vitals-panel-item vitals-panel-item-stacked',
                layout_manager: new Clutter.BoxLayout({ orientation: Clutter.Orientation.VERTICAL }),
                y_align: Clutter.ActorAlign.CENTER
            })
            : new St.BoxLayout({ style_class: 'vitals-panel-item' });
        this._hotItems[key] = item;
        this._menuLayout.add_child(item);

        if (indicator === PanelIndicator.ICON || indicator === PanelIndicator.ICON_ABOVE) {
            let icon = this._defaultIcon(key);
            if (stacked) icon.x_align = Clutter.ActorAlign.CENTER;
            if (gicon) icon.gicon = gicon;
            item.add_child(icon);
        } else if (indicator !== PanelIndicator.NONE) {
            let text = this._panelText(key);
            if (text) {
                item.add_child(new St.Label({
                    style_class: 'vitals-panel-text',
                    text,
                    x_align: stacked ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.FILL,
                    y_expand: !stacked,
                    y_align: Clutter.ActorAlign.CENTER
                }));
            }
        }

        // don't add a label when no sensors are in the panel
        if (key == '_default_icon_') return;

        let label = new St.Label({
            style_class: this._settings.get_boolean('fixed-widths')
                ? 'vitals-panel-label vitals-panel-label-fixed'
                : 'vitals-panel-label',
            text: value ?? '',
            style: style || null,
            x_align: stacked ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.FILL,
            y_expand: !stacked,
            y_align: Clutter.ActorAlign.CENTER
        });
        // attempt to prevent ellipsizes
        label.get_clutter_text().ellipsize = 0;
        // fixed widths leave spare room; keep the value centered under its icon or text
        if (stacked) label.get_clutter_text().x_align = Clutter.ActorAlign.CENTER;
        // keep track of label for removal later
        this._hotLabels[key] = label;
        // prevent "called on the widget"  "which is not in the stage" errors by adding before width below
        item.add_child(label);

        // support for fixed widths #55, save label (text) width
        this._widths[key] = label.get_clutter_text().width;
    }

    _showHideSensorsChanged(self, sensor) {
        const sensorName = sensor.substr(5);
        const visible = this._settings.get_boolean(sensor);
        if(sensorName === 'gpu') {
            for(let i = 1; i <= this._numGpus; i++)
                this._setGroupVisible(sensorName + '#' + i, visible);
        } else
            this._setGroupVisible(sensorName, visible);

        // prefs may have removed this group's sensors from hot-sensors; rebuild panel/menu
        this._redrawMenu();
    }

    _setGroupVisible(key, visible) {
        // History mode hides every group; remember the change for the return to Live
        if (this._groupVisibilityBeforeHistory)
            this._groupVisibilityBeforeHistory[key] = visible;
        else
            this._groups[key].visible = visible;
    }

    _positionInPanelChanged() {
        this.container.get_parent().remove_child(this.container);
        let position = this._positionInPanel();

        // allows easily addressable boxes
        let boxes = {
            left: Main.panel._leftBox,
            center: Main.panel._centerBox,
            right: Main.panel._rightBox
        };

        // update position when changed from preferences
        boxes[position[0]].insert_child_at_index(this.container, position[1]);
    }

    _removeHotItems(){
        for (let key in this._hotItems) {
            this._removeHotItem(key);
        }
    }

    _removeHotItem(key) {
        if (key in this._hotItems) {
            delete this._hotLabels[key];
            delete this._widths[key];
            this._hotItems[key].destroy();
            delete this._hotItems[key];
        }
    }

    // Match the panel to the saved list, which Preferences can reorder (#93), add to and remove from.
    _syncHotItems() {
        let keys = pinnedSensors(this._settings.get_strv('hot-sensors'));
        if (keys.length === 0)
            keys = ['_default_icon_'];

        for (let key of Object.keys(this._hotItems)) {
            if (!keys.includes(key))
                this._removeHotItem(key);
        }

        let added = keys.filter(key => !(key in this._hotItems));
        for (let key of added)
            this._drawHotItem(key);

        keys.forEach((key, index) => this._menuLayout.set_child_at_index(this._hotItems[key], index));

        for (let key in this._sensorMenuItems) {
            if (!key.includes('-group'))
                this._sensorMenuItems[key].checked = key in this._hotLabels;
        }

        // sensors are only read while pinned or while the menu is open
        if (added.length > 0)
            this._querySensors();
    }

    _redrawMenu() {
        for (let key in this._sensorMenuItems) {
            if (key.includes('-group')) continue;
            let item = this._sensorMenuItems[key];
            delete this._sensorMenuItems[key];
            item.destroy();
        }

        // group headers persist across row rebuilds; refresh pack (original vs gnome)
        for (let groupName in this._groups)
            this._groups[groupName].icon.gicon = Gio.icon_new_for_string(this._sensorIconPath(groupName));

        this._sensors.resetHistory(false);
        this._removeHotItems();
        this._drawMenu();
        this._values.resetHistory(this._numGpus);
        this._querySensors();
    }

    _drawMenu() {
        // grab list of selected menubar icons
        for (let key of this._settings.get_strv('hot-sensors'))
            this._drawHotItem(key);
    }

    _drawHotItem(key) {
        // reuse dropdown value/icon/style so pin doesn't flash "…" or uncolored text
        let menuItem = this._sensorMenuItems[key];
        this._createHotItem(key, menuItem?.value, menuItem?.gicon, menuItem?.valueStyle);
    }

    _destroyTimer() {
        if (this._refreshTimeoutId != null) {
            GLib.Source.remove(this._refreshTimeoutId);
            this._refreshTimeoutId = null;
        }
    }

    _updateDisplay(label, value, type, key, style) {
        // update sensor value in menubar
        let hotLabel = this._hotLabels[key];
        if (hotLabel) {
            hotLabel.set_text(value);
            hotLabel.style = style;

            // support for fixed widths #55
            if (this._settings.get_boolean('fixed-widths')) {
                // grab text box width and see if new text is wider than old text
                let width2 = hotLabel.get_clutter_text().width;
                if (width2 > this._widths[key]) {
                    hotLabel.set_width(width2);
                    this._widths[key] = width2;
                }
            }
        }

        // have we added this sensor before?
        let item = this._sensorMenuItems[key];
        if (item) {
            // update sensor value in the group
            item.value = value;
            item.valueStyle = style;
        } else if (type.includes('-group')) {
            // update text next to group header
            let group = type.split('-')[0];
            let statusLabel = this._groups[group]?._statusLabel;
            if (statusLabel) {
                statusLabel.text = value;
                statusLabel.style = style;
                this._sensorMenuItems[type] = this._groups[group];
            }
        } else {
            // add item to group for the first time
            let sensor = { 'label': label, 'value': value, 'type': type }
            this._appendMenuItem(sensor, key);
            this._sensorMenuItems[key].valueStyle = style;
        }
    }

    _appendMenuItem(sensor, key) {
        let split = sensor.type.split('-');
        let type = split[0];
        let icon = (split.length == 2)?'icon-' + split[1]:'icon';
        let gicon = Gio.icon_new_for_string(this._sensorIconPath(type, icon));

        let item = new MenuItem.MenuItem(gicon, key, sensor.label, sensor.value, this._hotLabels[key]);
        item.connect('toggle', (self) => {
            // the top bar follows this setting, see _syncHotItems()
            let hotSensors = this._settings.get_strv('hot-sensors');
            this._settings.set_strv('hot-sensors', setSensorPinned(hotSensors, self.key, self.checked));
        });

        this._sensorMenuItems[key] = item;
        let i = Object.keys(this._sensorMenuItems[key]).length;

        // alphabetize the sensors for these categories
        if (this._settings.get_boolean('alphabetize')) {
            let menuItems = this._groups[type].menu._getMenuItems();
            for (i = 0; i < menuItems.length; i++)
                // use natural sort order for system load, etc
                if (menuItems[i].label.localeCompare(item.label, undefined, { numeric: true, sensitivity: 'base' }) > 0)
                    break;
        }

        this._groups[type].menu.addMenuItem(item, i);
    }

    _defaultLabel() {
        return new St.Label({
               y_expand: true,
                y_align: Clutter.ActorAlign.CENTER
        });
    }

    _panelText(key) {
        let custom = this._settings.get_value('panel-text-labels').deepUnpack();
        return custom[key]?.trim() || defaultPanelLabel(key, this._numGpus > 1);
    }

    _defaultIcon(key) {
        let split = key.replaceAll('_', ' ').trim().split(' ')[0].split('-');
        let type = split[0];
        let panelType = type.startsWith('gpu') ? 'gpu' : type;
        if (type === 'network' && (split[1] === 'rx' || split[1] === 'tx'))
            panelType += '-' + split[1];
        let iconStyle = this._settings.get_int('icon-style') === 1 ? 'gnome' : 'original';

        let icon = new St.Icon({
          style_class: `system-status-icon vitals-panel-icon vitals-panel-icon-${panelType} vitals-panel-icon-${iconStyle}`,
            reactive: true
        });

        // second condition prevents crash due to issue #225, which started when _max_ was moved to the end
        // don't use the default system icon if the type is a gpu; use the universal gpu icon instead
        if (type == 'default' || (!(type in this._sensorIcons) && !type.startsWith('gpu'))) {
            icon.gicon = Gio.icon_new_for_string(this._sensorIconPath('system'));
        } else { // support for hide icons #80
            let iconObj = (split.length == 2)?'icon-' + split[1]:'icon';
            icon.gicon = Gio.icon_new_for_string(this._sensorIconPath(type, iconObj));
        }

        return icon;
    }

    _sensorIconPath(sensor, icon = 'icon') {
        let sensorKey = sensor;

        // If the sensor is a numbered gpu, use the gpu icon. Otherwise use whatever icon associated with the sensor name.
        if (sensor.startsWith('gpu')) sensorKey = 'gpu';

        // allows country flags to show
        const icons = this._sensorIcons[sensorKey];
        if (sensorKey === 'network' && icon.startsWith('icon-') && !(icons && icons[icon])) {
            let cc = icon.slice('icon-'.length);
            if (/^[a-z]{2}$/.test(cc))
                return this._extensionObject.path + '/icons/flags/1x1/' + cc + '.svg';
        }

        const iconPathPrefixIndex = this._settings.get_int('icon-style');
        return this._extensionObject.path + this._sensorsIconPathPrefix[iconPathPrefixIndex] + icons[icon];
    }

    _ucFirst(string) {
        if(string.startsWith('gpu')) return 'Graphics';
        return string.charAt(0).toUpperCase() + string.slice(1);
    }

    _positionInPanel() {
        let alignment = '';
        let gravity = 0;
        let arrow_pos = 0;

        switch (this._settings.get_int('position-in-panel')) {
            case 0: // left
                alignment = 'left';
                gravity = -1;
                arrow_pos = 1;
                break;
            case 1: // center
                alignment = 'center';
                gravity = -1;
                arrow_pos = 0.5;
                break;
            case 2: // right
                alignment = 'right';
                gravity = 0;
                arrow_pos = 0;
                break;
            case 3: // far left
                alignment = 'left';
                gravity = 0;
                arrow_pos = 1;
                break;
            case 4: // far right
                alignment = 'right';
                gravity = -1;
                arrow_pos = 0;
                break;
        }

        let centered = this._settings.get_boolean('menu-centered')
        if (centered) arrow_pos = 0.5;

        // set arrow position when initializing and moving vitals
        this.menu._arrowAlignment = arrow_pos;

        return [alignment, gravity];
    }

    _querySensors() {
        // figure out last run time
        let now = new Date().getTime();
        let dwell = (now - this._last_query) / 1000;
        this._last_query = now;

        // panel labels only when closed — `_default_icon_` is in _hotItems, not _hotLabels
        // empty set still queries so dwell-based sensors keep warm baselines
        let wantedKeys = this.menu.isOpen ? null : new Set(Object.keys(this._hotLabels));

        this._sensors.query((label, value, type, format) => {
            // reads started here can finish after destroy(), which nulls _sensors
            if (!this._sensors)
                return;

            let typeKey = type.replace('-group', '');
            if (/^network-(?!rx$|tx$)/.test(typeKey)) typeKey = 'network';
            let key = '_' + typeKey + '_' + label.replaceAll(' ', '_').toLowerCase() + '_';

            // issue #557 - interface is gone, drop it rather than show its last reading
            if (value == 'destroy') {
                this._values.removeNetworkSensor(key, label, type.replace('network-', ''));
                if (key in this._sensorMenuItems) {
                    this._sensorMenuItems[key].destroy();
                    delete this._sensorMenuItems[key];
                }
                this._removeHotItem(key);

                // an empty panel box leaves no way to open the menu
                if (Object.keys(this._hotItems).length == 0)
                    this._createHotItem('_default_icon_');
                return;
            }

            // if a sensor is disabled, gray it out
            if (key in this._sensorMenuItems) {
                this._sensorMenuItems[key].setSensitive((value!='disabled'));

                // don't continue below, last known value is shown
                if (value == 'disabled') return;
            } else if (value == 'disabled' && type.includes('-group')) {
                // group headers are not menu rows; formatting 'disabled' yields NaN
                return;
            }

            // add/initialize any gpu groups that we haven't added yet
            if (typeKey.startsWith('gpu') && typeKey !== 'gpu#1') {
                const split = typeKey.split('#');
                if(split.length == 2 && this._numGpus < parseInt(split[1])) {
                    // occasionally two lines from nvidia-smi will be read at once
                    // so we only actually update the number of gpus if we have recieved multiple lines at least 3 times in a row
                    // i.e. we make sure that mutiple queries have detected a new gpu back-to-back
                    if(this._newGpuDetectedCount < 2) {
                        this._newGpuDetected = true;
                        return;
                    }

                    this._numGpus = parseInt(split[1]);
                    this._newGpuDetectedCount = 0;
                    this._newGpuDetected = false;
                    // change label for gpu 1 from "Graphics" to "Graphics 1" since we have multiple gpus now
                    this._groups['gpu#1'].label.text = this._ucFirst('gpu#1') + ' 1';
                    for(let i = 2; i <= this._numGpus; i++)
                        if(!('gpu#' + i in this._groups))
                            this._initializeMenuGroup('gpu#' + i, 'gpu', ' ' + i, Object.keys(this._groups).length);
                }
            }

            let items = this._values.returnIfDifferent(dwell, label, value, type, format, key);
            for (let item of items) {
                if (item.type.startsWith('network-') && item.type.length == 10 && item.type != 'network-rx' && item.type != 'network-tx') {
                    // Geo / flags: stable key (no country in key); type stays network-<cc> for icon-us etc.
                    const stem = item.type.slice('network-'.length);
                    let flagGIcon = Gio.icon_new_for_string(this._sensorIconPath('network', 'icon-' + stem));
                    if (this._hotItems[item.key]) {
                        // change icon in menu bar
                        let icon = this._hotItems[item.key].get_first_child();
                        if (icon instanceof St.Icon)
                        icon.gicon = flagGIcon;
                    }
                    // change icon in dropdown
                    let menuRow = this._sensorMenuItems[item.key];
                    if (menuRow) menuRow.gicon = flagGIcon;
                }

                this._updateDisplay(_(item.label), item.value, item.type, item.key, item.style);
            }
        }, dwell, wantedKeys);

        // if a new gpu has been detected during the last query, then increment the amount of times we've detected a new gpu
        if(this._newGpuDetected) this._newGpuDetectedCount++;
        else this._newGpuDetectedCount = 0;
        this._newGpuDetected = false;

        if (this._historyChartEnabled()) {
            this._processSampler.sample();
            if (now - this._lastHistorySave >= HISTORY_SAVE_INTERVAL_MS) {
                this._lastHistorySave = now;
                this._values.saveTimeSeries();
                this._processSampler.save();
            }
        }
    }

    _saveHistory() {
        if (!this._historyChartEnabled())
            return;
        this._values.saveTimeSeries(true);
        this._processSampler.save(true);
    }

    destroy() {
        this._destroyTimer();
        this._values.setTimePointCallback(null);
        global.disconnect(this._shutdownId);
        this._processSampler.stop();
        this._saveHistory();
        this._removeHistoryChart();

        this._settings.disconnectObject(this);
        this.menu.disconnectObject(this);

        // the query callback returns when this is null, so late reads do nothing
        this._sensors.destroy();
        this._sensors = null;

        this._hotLabels = {};
        this._hotItems = {};
        this._sensorMenuItems = {};

        super.destroy();
    }
});

export default class VitalsExtension extends Extension {
    enable() {
        upgradeSettings(this.getSettings());
        vitalsMenu = new VitalsMenuButton(this);
        let position = vitalsMenu._positionInPanel();
        Main.panel.addToStatusArea('vitalsMenu', vitalsMenu, position[1], position[0]);
    }

    disable() {
        vitalsMenu.destroy();
        vitalsMenu = null;
    }
}
