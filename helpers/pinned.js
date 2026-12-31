/* Helpers for the list of sensors pinned to the panel (hot-sensors), shared by shell and preferences. */

import { sensorCatalog } from './catalog.js';

const DEFAULT_ICON_KEY = '_default_icon_';

// panel-indicator values, in the order of the drop-down in prefs.ui
export const PanelIndicator = { ICON: 0, TEXT: 1, TEXT_ABOVE: 2, ICON_ABOVE: 3, NONE: 4 };

const aggregateLabels = {
    'avg': 'Average',
    'min': 'Minimum',
    'max': 'Maximum',
};

const networkAggregateLabels = {
    'boot': 'Boot',
    'ses': 'Session',
    'max': 'Device',
};

function ucFirst(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

// Real sensors in panel order, without the placeholder icon or duplicates.
export function pinnedSensors(hotSensors) {
    return [...new Set(hotSensors)].filter(key => key !== DEFAULT_ICON_KEY);
}

// Give key the position targetKey holds now, shifting the sensors in between.
export function movePinnedSensor(hotSensors, key, targetKey) {
    let sensors = pinnedSensors(hotSensors);
    let from = sensors.indexOf(key);
    let to = sensors.indexOf(targetKey);
    if (from < 0 || to < 0 || from === to)
        return null;

    sensors.splice(from, 1);
    sensors.splice(to, 0, key);
    return sensors;
}

// Add key to the end of the list, or take it out. An empty panel gets the placeholder
// icon, or there would be nothing to click.
export function setSensorPinned(hotSensors, key, pinned) {
    let sensors = pinnedSensors(hotSensors).filter(other => other !== key);
    if (pinned)
        sensors.push(key);
    return sensors.length > 0 ? sensors : [DEFAULT_ICON_KEY];
}

// Catalog name of the section a sensor belongs to, e.g. 'network' or 'gpu'.
export function sensorSection(key) {
    return key.replace(/^_+/, '').split(/[_#-]/)[0];
}

// Totals and averages that values.js calculates from the given sensors.
export function aggregateKeys(keys) {
    let counts = {};
    for (let key of keys) {
        let type = key.replace(/^_+/, '').split('_')[0];
        counts[type] = (counts[type] ?? 0) + 1;
    }

    return Object.entries(counts).flatMap(([type, count]) => {
        let names = [];
        if (type === 'network-rx' || type === 'network-tx')
            names = Object.keys(networkAggregateLabels);
        else if (sensorCatalog[type]?.hwmon && count > 1)
            names = Object.keys(aggregateLabels);
        return names.map(name => `__${type}_${name}__`);
    });
}

// Text the top bar shows for a sensor without a custom label, e.g. 'CPU' or 'GPU2'.
export function defaultPanelLabel(key, multipleGpus) {
    let [type] = key.replace(/^_+/, '').split('_');
    let [typeName, variant] = type.split('-');
    let [group, number] = typeName.split('#');

    let labels = sensorCatalog[group];
    let text = labels?.['text-' + variant] ?? labels?.['text'] ?? '';
    return number && multipleGpus ? text + number : text;
}

// Untranslated display parts for a pinned sensor. Labels are lowercased when keys
// are built, so prefer the label reported by the sensor itself when there is one.
export function describePinnedSensor(key) {
    let [type, ...words] = key.replace(/^_+|_+$/g, '').split('_');
    let name = words.join(' ');
    let [typeName, variant] = type.split('-');
    let [group, number] = typeName.split('#');

    let label = ucFirst(name);
    if (key.startsWith('__')) {
        if (group === 'network' && name in networkAggregateLabels)
            label = `${networkAggregateLabels[name]} ${variant}`;
        else if (name in aggregateLabels)
            label = aggregateLabels[name];
    }

    let icons = sensorCatalog[group] ?? sensorCatalog['system'];
    return {
        group: group === 'gpu' ? 'Graphics' : ucFirst(group),
        number: number ? parseInt(number) : 1,
        label: label || ucFirst(group),
        icon: icons['icon-' + variant] ?? icons['icon'],
    };
}
