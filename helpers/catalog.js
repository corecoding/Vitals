/* Shared sensor catalog for shell and preferences. */
import {formatHasThresholds} from './thresholds.js';

// colorFormats: formats that the group-wide ("All sensors") color scale applies
// to. A sensor in any other format that has a threshold unit (see thresholds.js)
// takes a color scale of its own, since its unit differs from the group's.
export const sensorCatalog = {
    'temperature' : { 'icon': 'temperature-symbolic.svg', colorFormats: ['temp'] },
        'voltage' : { 'icon': 'voltage-symbolic.svg' },
            'fan' : { 'icon': 'fan-symbolic.svg', colorFormats: ['fan'] },
          'power' : { 'icon': 'power-symbolic.svg' },
         'memory' : { 'icon': 'memory-symbolic.svg', 'icon-swap': 'swap-symbolic.svg', colorFormats: ['percent'] },
      'processor' : { 'icon': 'cpu-symbolic.svg', colorFormats: ['percent'] },
         'system' : { 'icon': 'system-symbolic.svg', colorFormats: ['load'] },
        'network' : { 'icon': 'network-symbolic.svg',
                   'icon-rx': 'network-download-symbolic.svg',
                   'icon-tx': 'network-upload-symbolic.svg'
        },
        'storage' : { 'icon': 'storage-symbolic.svg' },
        'battery' : { 'icon': 'battery-symbolic.svg', colorFormats: ['percent'] },
            'gpu' : { 'icon': 'gpu-symbolic.svg', colorFormats: ['percent'] }
        };

export function sensorGroupFromType(type) {
    let group = (type || '').replace(/-group$/, '');
    if (group.startsWith('gpu'))
        return 'gpu';
    return group.replace(/#\d+$/, '');
}

export function colorSettingsKeys() {
    return Object.keys(sensorCatalog)
        .filter(group => sensorCatalog[group].colorFormats)
        .map(group => `${group}-colors`);
}

// GSettings key for threshold colors for a live sensor (shared by values + prefs).
export function colorsKeyForSensor(type, format) {
    // All temperatures share the temperature threshold UI, including GPU rows.
    if (format === 'temp')
        return 'temperature-colors';

    const group = sensorGroupFromType(type);
    if (sensorCatalog[group]?.colorFormats && formatHasThresholds(format))
        return `${group}-colors`;

    return null;
}

// Whether the group-wide ("All sensors") scale applies to this sensor.
export function groupColorsApplyTo(type, format) {
    if (format === 'temp')
        return true;

    const formats = sensorCatalog[sensorGroupFromType(type)]?.colorFormats;
    return !!formats && formats.includes(format);
}

// Format the group-wide scale of a color page is entered in.
export function groupColorFormat(pageName) {
    return sensorCatalog[pageName]?.colorFormats?.[0] || null;
}

export function colorPageForSensor(type, format) {
    let key = colorsKeyForSensor(type, format);
    return key ? key.slice(0, -'-colors'.length) : null;
}
