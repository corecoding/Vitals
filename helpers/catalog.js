/* Shared sensor catalog for shell and preferences.
 *
 * icon, icon-<variant>   file in icons/<style>/
 * text, text-<variant>   default top bar label when the indicator is set to text
 * hwmon                  sysfs file prefix for hardware monitor sensors (temp1_input, in0_input, ...)
 * colorFormats           value formats that support color thresholds
 */
export const sensorCatalog = {
    'temperature' : { 'icon': 'temperature-symbolic.svg', 'text': 'TEMP', hwmon: 'temp', colorFormats: ['temp'] },
        'voltage' : { 'icon': 'voltage-symbolic.svg', 'text': 'VOLT', hwmon: 'in' },
            'fan' : { 'icon': 'fan-symbolic.svg', 'text': 'FAN', hwmon: 'fan', colorFormats: ['fan'] },
          'power' : { 'icon': 'power-symbolic.svg', 'text': 'PWR', hwmon: 'power' },
         'memory' : { 'icon': 'memory-symbolic.svg', 'text': 'RAM',
                 'icon-swap': 'swap-symbolic.svg', 'text-swap': 'SWAP',
                 colorFormats: ['percent']
        },
      'processor' : { 'icon': 'cpu-symbolic.svg', 'text': 'CPU', colorFormats: ['percent'] },
         'system' : { 'icon': 'system-symbolic.svg', 'text': 'SYS', colorFormats: ['load'] },
        'network' : { 'icon': 'network-symbolic.svg', 'text': 'NET',
                   'icon-rx': 'network-download-symbolic.svg', 'text-rx': 'DL',
                   'icon-tx': 'network-upload-symbolic.svg', 'text-tx': 'UL'
        },
        'storage' : { 'icon': 'storage-symbolic.svg', 'text': 'DISK' },
        'battery' : { 'icon': 'battery-symbolic.svg', 'text': 'BAT', colorFormats: ['percent'] },
            'gpu' : { 'icon': 'gpu-symbolic.svg', 'text': 'GPU', colorFormats: ['percent'] }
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
    const formats = sensorCatalog[group]?.colorFormats;
    if (formats && formats.includes(format))
        return `${group}-colors`;

    return null;
}

export function colorPageForSensor(type, format) {
    let key = colorsKeyForSensor(type, format);
    return key ? key.slice(0, -'-colors'.length) : null;
}
