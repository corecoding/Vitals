/* Threshold units for color scales, shared by shell and preferences.
 *
 * Each value format compares against its threshold in one fixed unit, no
 * matter which unit the reading is shown in. Memory is shown as MiB or GiB
 * depending on its size, but its thresholds are always GiB (GB with decimal
 * units), so 30 means 30 GiB and 0.5 means 512 MiB.
 *
 * `settings` only needs get_int(), so a Gio.Settings or a test stub works.
 */

const binaryOrDecimal = (settings, key, decimal, binary) =>
    settings.get_int(key) ? decimal : binary;

const measurementBase = (settings, key) => settings.get_int(key) ? 1000 : 1024;

const thresholdFormats = {
    // fraction of 1, compared as 0-100 like the displayed percentage
    'percent': {
        unit: () => '%',
        value: raw => Math.min(raw * 100, 100),
    },
    // millidegrees Celsius, compared in the displayed temperature unit
    'temp': {
        unit: settings => settings.get_int('unit') === 1 ? '°F' : '°C',
        value: (raw, settings) => {
            let celsius = raw / 1000;
            return settings.get_int('unit') === 1 ? (9 / 5) * celsius + 32 : celsius;
        },
    },
    'fan': {
        unit: () => 'RPM',
        value: raw => raw,
    },
    // millivolts
    'in': {
        unit: () => 'V',
        value: raw => raw / 1000,
    },
    // microwatts
    'power': {
        unit: () => 'W',
        value: raw => raw / 1000000,
    },
    // hertz; clocks are compared in GHz, so 0.4 means 400 MHz
    'hertz': {
        unit: () => 'GHz',
        value: raw => raw / 1e9,
    },
    // display refresh rate, in hertz
    'refresh': {
        unit: () => 'Hz',
        value: raw => raw,
    },
    // /proc/meminfo style KiB; scaled the same way the value is displayed
    'memory': {
        unit: settings => binaryOrDecimal(settings, 'memory-measurement', 'GB', 'GiB'),
        value: (raw, settings) => raw / Math.pow(measurementBase(settings, 'memory-measurement'), 2),
    },
    // bytes
    'storage': {
        unit: settings => binaryOrDecimal(settings, 'storage-measurement', 'GB', 'GiB'),
        value: (raw, settings) => raw / Math.pow(measurementBase(settings, 'storage-measurement'), 3),
    },
    // bytes per second
    'speed': {
        unit: settings => settings.get_int('network-speed-format') === 1 ? 'Mbps' : 'MB/s',
        value: (raw, settings) => (settings.get_int('network-speed-format') === 1 ? raw * 8 : raw) / 1e6,
    },
    // microamps
    'milliamp': {
        unit: () => 'mA',
        value: raw => raw / 1000,
    },
    // microamp hours
    'milliamp-hour': {
        unit: () => 'mAh',
        value: raw => raw / 1000,
    },
    // microwatts
    'watt': {
        unit: () => 'W',
        value: raw => raw / 1000000,
    },
    // watts
    'watt-gpu': {
        unit: () => 'W',
        value: raw => raw,
    },
    // microwatt hours
    'watt-hour': {
        unit: () => 'Wh',
        value: raw => raw / 1000000,
    },
    // load average, no unit
    'load': {
        unit: () => '',
        value: raw => raw,
    },
};

// True when readings in this format can be colored.
export function formatHasThresholds(format) {
    return Object.hasOwn(thresholdFormats, format);
}

// Unit label for thresholds of this format ('' for unitless), or null.
export function thresholdUnit(format, settings) {
    if (!formatHasThresholds(format))
        return null;
    return thresholdFormats[format].unit(settings);
}

// Raw sensor reading converted to its threshold unit, or null.
export function thresholdValue(raw, format, settings) {
    if (!formatHasThresholds(format) || raw === null || raw === undefined || raw === '')
        return null;

    let number = Number(raw);
    if (!Number.isFinite(number))
        return null;

    let value = thresholdFormats[format].value(number, settings);
    return Number.isFinite(value) ? value : null;
}
