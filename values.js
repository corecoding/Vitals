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

import GObject from 'gi://GObject';

import {colorsKeyForSensor} from './helpers/catalog.js';
import {getUsageColor} from './helpers/colors.js';

const cbFun = (d, c) => {
    let bb = d[1] % c[0],
        aa = (d[1] - bb) / c[0];
    aa = aa > 0 ? aa + c[1] : '';

    return [d[0] + aa, bb];
};

const decimal = [ 'B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB' ];
const binary = [ 'B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB', 'ZiB', 'YiB' ];
const hertz = [ 'Hz', 'KHz', 'MHz', 'GHz', 'THz', 'PHz', 'EHz', 'ZHz' ];

// 1536 bytes with a unit of 1024 is [1.5, 1]: the scaled value, and how many steps up it is
const autoScale = (value, unit) => {
    if (!(value > 0)) return [value, 0];

    let exp = Math.max(0, Math.floor(Math.log(value) / Math.log(unit)));
    if (value >= Math.pow(unit, exp) * (unit - 0.05)) exp++;
    return [value / Math.pow(unit, exp), exp];
};

export const Values = GObject.registerClass({
       GTypeName: 'Values',
}, class Values extends GObject.Object {

    _init(settings, sensorIcons) {
        this._settings = settings;
        this._sensorIcons = sensorIcons;

        this._networkSpeedOffset = {};
        this._networkSpeeds = {};

        this._history = {};
        this.resetHistory();
    }

    _legible(value, sensorClass, type, sensorKey = null) {
        let unit = 1000;
        if (value === null)
            return { text: 'N/A', style: '' };
        let use_higher_precision = this._settings.get_boolean('use-higher-precision');
        let one_or_two_decimals = use_higher_precision ? '%.2f %s' : '%.1f %s';

        let format = '';
        let ending = '';
        let exp = 0;

        switch (sensorClass) {
            case 'percent':
                format = (use_higher_precision)?'%.1f%s':'%d%s';
                value = value * 100;
                if (value > 100) value = 100;
                ending = '%';
                break;
            case 'temp':
                value = value / 1000;
                ending = '°C';

                // are we converting to fahrenheit?
                if (this._settings.get_int('unit') == 1) {
                    value = ((9 / 5) * value + 32);
                    ending = '°F';
                }

                format = (use_higher_precision)?'%.1f%s':'%d%s';
                break;
            case 'fan':
                format = '%d %s';
                ending = 'RPM';
                break;
            case 'in': // voltage
                value = value / 1000;
                format = ((value >= 0) ? '+' : '-') + one_or_two_decimals;
                ending = 'V';
                break;
            case 'power': // hwmon reports microwatts
                value = value / 1000000;
                format = one_or_two_decimals;
                ending = 'W';
                break;
            case 'hertz':
                [value, exp] = autoScale(value, unit);
                format = one_or_two_decimals;
                ending = hertz[exp];
                break;
            case 'memory':
            case 'storage':
            case 'storage-speed':
                let use_decimal = this._settings.get_int(sensorClass == 'memory' ? 'memory-measurement' : 'storage-measurement');
                unit = use_decimal ? 1000 : 1024;
                // memory is reported in units of 1024 bytes
                if (sensorClass == 'memory' && value > 0) value *= 1024;

                [value, exp] = autoScale(value, unit);
                format = one_or_two_decimals;
                ending = (use_decimal ? decimal : binary)[exp];
                if (sensorClass == 'storage-speed') ending += '/s';
                break;
            case 'speed':
                let use_bps = this._settings.get_int('network-speed-format') == 1;
                let fixed_unit = this._settings.get_int('network-speed-unit');
                if (use_bps && value > 0) value *= 8;

                // a fixed unit is 1 for K or 2 for M
                [value, exp] = fixed_unit > 0 && value > 0
                    ? [value / Math.pow(unit, fixed_unit), fixed_unit]
                    : autoScale(value, unit);
                format = use_higher_precision ? '%.1f %s' : '%.0f %s';
                ending = use_bps ? decimal[exp].replace('B', 'bps') : decimal[exp] + '/s';
                break;
            case 'runtime':
            case 'uptime':
                let scale = [24, 60, 60];
                let units = ['d ', 'h ', 'm '];

                // show seconds on higher precision or if value under a minute
                if (sensorClass != 'runtime' && (use_higher_precision || value < 60)) {
                    scale.push(1);
                    units.push('s ');
                }

                let rslt = scale.map((d, i, a) => a.slice(i).reduce((d, c) => d * c))
                    .map((d, i) => ([d, units[i]]))
                    .reduce(cbFun, ['', value]);

                value = rslt[0].trim();

                format = '%s';
                break;
            case 'watt':
                format = ((value > 0) ? '+' : '') + one_or_two_decimals;
                value = value / 1000000;
                ending = 'W';
                break;
            case 'watt-gpu':
                format = one_or_two_decimals;
                ending = 'W';
                break;
            case 'watt-hour':
                format = one_or_two_decimals;
                value = value / 1000000;
                ending = 'Wh';
                break;
            case 'load':
                format = one_or_two_decimals;
                value = parseFloat(value);
                break;
            case 'pcie':
                let split = value.split('x');
                value = 'PCIe ' + parseInt(split[0]) + (split.length > 1 ? ' x' + parseInt(split[1]) : '');
                format = '%s';
                break;
            default:
                format = '%s';
                break;
        }

        let numeric = (typeof value === 'number' && Number.isFinite(value)) ? value : null;
        return {
            text: format.format(value, ending).trim(),
            style: this._styleFor(numeric, type, sensorClass, sensorKey),
        };
    }

    _styleFor(numeric, type, format, sensorKey = null) {
        let colorsKey = colorsKeyForSensor(type, format);
        if (!colorsKey || numeric === null || !Number.isFinite(numeric))
            return '';

        return getUsageColor(numeric, this._settings.get_strv(colorsKey), sensorKey);
    }

    returnIfDifferent(dwell, label, value, type, format, key) {
        let output = [];
        let add = (label, value, format, type, key) => {
            let { text, style } = this._legible(value, format, type, key);
            output.push({ label, value: text, style, type, key });
        };

        let isTraffic = type == 'network-rx' || type == 'network-tx';

        // Use one history bucket for network-<cc> types (geo IP), except for rx/tx.
        let historyType = (/^network-(?!rx$|tx$)[a-z]{2}(?:-group)?$/.test(type)) ? 'network' : type;

        // make sure the keys exist
        let history = this._history[historyType] ??= {};
        let previous = history[key];

        // no sense in continuing when the raw value has not changed
        if (!isTraffic && previous && previous[1] == value)
            return output;

        // is the value different from last time?
        let legible = this._legible(value, format, type, key);

        // don't return early when dealing with network traffic
        if (!isTraffic) {
            // only update when we are coming through for the first time, or if a value has changed
            if (previous && previous[0] == legible.text)
                return output;

            // add label as it was sent from sensors class; type stays e.g. network-us for display/icons
            output.push({ label, value: legible.text, style: legible.style, type, key });
        }

        // save previous values to update screen on changes only
        history[key] = [legible.text, value];

        // process average, min and max values
        if (this._sensorIcons[type]?.hwmon) {
            let vals = Object.values(history).map(x => parseFloat(x[1]));
            let avg = vals.reduce((a, b) => a + b) / vals.length;

            // show value in group even if there is one value present
            add(type, avg, format, type + '-group', '');

            // If only one value is present, don't display avg, min and max
            if (vals.length > 1) {
                add('Average', avg, format, type, '__' + type + '_avg__');
                add('Minimum', Math.min(...vals), format, type, '__' + type + '_min__');
                add('Maximum', Math.max(...vals), format, type, '__' + type + '_max__');
            }
        } else if (isTraffic) {
            let direction = type.split('-')[1];

            // appends total upload and download for all interfaces for #216
            let sum = Object.values(history).reduce((total, x) => total + parseFloat(x[1]), 0);
            add('Boot ' + direction, sum, format, type, '__' + type + '_boot__');

            // per-iface byte counter at first sight; session = sum of deltas (#234)
            if (!(key in this._networkSpeedOffset))
                this._networkSpeedOffset[key] = value;

            let sessionBytes = 0;
            for (let k in history) {
                let cur = parseFloat(history[k][1]);
                sessionBytes += cur - (this._networkSpeedOffset[k] ?? cur);
            }
            add('Session ' + direction, sessionBytes, format, type, '__' + type + '_ses__');

            // calculate speed for this interface. No previous sample, a zero
            // baseline, or a counter reset (VPN/tunnel recycle) is not a rate.
            let prevBytes = previous ? parseFloat(previous[1]) : 0;
            let speed = (prevBytes && value >= prevBytes) ? (value - prevBytes) / dwell : 0;
            add(label, speed, 'speed', type, key);

            // store speed for Device report
            let speeds = this._networkSpeeds[direction] ??= {};
            speeds[label] ??= 0;

            // store value for next go around
            if (value > 0 || (value == 0 && !this._settings.get_boolean('hide-zeros')))
                speeds[label] = speed;

            // calculate total upload and download device speed
            for (let direction in this._networkSpeeds) {
                let total = Object.values(this._networkSpeeds[direction]).reduce((a, b) => a + b, 0);
                add('Device ' + direction, total, 'speed', 'network-' + direction, '__network-' + direction + '_max__');

                // append download speed to group itself
                if (direction == 'rx')
                    add(type, total, 'speed', type + '-group', '');
            }
        }

        return output;
    }

    // issue #557 - forget a removed interface, so its last counters stop being totalled
    removeNetworkSensor(key, label, direction) {
        for (let type of ['network', 'network-rx', 'network-tx'])
            if (type in this._history) delete this._history[type][key];

        delete this._networkSpeedOffset[key];

        if (direction in this._networkSpeeds)
            delete this._networkSpeeds[direction][label];
    }

    resetHistory(numGpus) {
        // don't call this._history = {}, as we want to keep network-rx and network-tx
        // otherwise network history statistics will start over
        for (let sensor in this._sensorIcons) {
            //each gpu has it's own sensor name and thus must be handled separately
            if(sensor === 'gpu') continue;

            this._history[sensor] = {};
            this._history[sensor + '-group'] = {};
        }

        for(let i = 1; i <= numGpus; i++){
            this._history['gpu#' + i] = {};
            this._history['gpu#' + i + '-group'] = {};
        }
    }
});
