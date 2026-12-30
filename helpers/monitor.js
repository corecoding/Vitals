// Prefer GNOME System Monitor when both apps are installed.
const monitorIds = [
    'org.gnome.SystemMonitor.desktop',
    'gnome-system-monitor.desktop',
    'org.gnome.Resources.desktop',
    'net.nokyan.Resources.desktop',
];

export function findMonitorApp(lookup) {
    for (const id of monitorIds) {
        const app = lookup(id);
        if (app)
            return app;
    }
    return null;
}
