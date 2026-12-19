// Run with gjs -m tools/test-monitor.js
import {findMonitorApp} from '../helpers/monitor.js';

const systemMonitor = 'org.gnome.SystemMonitor.desktop';
const legacyMonitor = 'gnome-system-monitor.desktop';
const resources = 'org.gnome.Resources.desktop';
const legacyResources = 'net.nokyan.Resources.desktop';

function check(installed, expected) {
    const apps = new Map(installed.map(id => [id, {id}]));
    const actual = findMonitorApp(id => apps.get(id));
    if (actual !== (apps.get(expected) ?? null))
        throw new Error(`Expected ${expected}, got ${actual?.id} for [${installed}]`);
}

check([], null);
check(['unrelated.desktop'], null);
check([resources], resources);
check([legacyResources], legacyResources);
check([systemMonitor], systemMonitor);
check([legacyMonitor], legacyMonitor);
check([resources, systemMonitor], systemMonitor);
check([resources, legacyMonitor], legacyMonitor);
check([legacyResources, resources], resources);
print('Monitor selection checks passed');
