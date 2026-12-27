import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

/**
 * A file in the Vitals cache directory. Only its owner can read it, since process names
 * are stored there too. Failures are only logged: losing a cache is harmless.
 */
export class CacheFile {
    constructor(name) {
        this._path = GLib.build_filenamev([GLib.get_user_cache_dir(), 'vitals', name]);
        this._cancellable = null;
    }

    _cancelSave() {
        this._cancellable?.cancel();
        this._cancellable = null;
    }

    load() {
        try {
            return GLib.file_get_contents(this._path)[1];
        } catch (e) {
            return null; // nothing saved yet
        }
    }

    // Blocking, for teardown when there is no later main loop iteration to rely on
    save(bytes) {
        this._cancelSave();
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(this._path), 0o755);
            GLib.file_set_contents_full(this._path, bytes, GLib.FileSetContentsFlags.CONSISTENT, 0o600);
        } catch (e) {
            console.warn(`Vitals: could not save ${this._path}: ${e.message}`);
        }
    }

    saveAsync(bytes) {
        this._cancelSave();
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        GLib.mkdir_with_parents(GLib.path_get_dirname(this._path), 0o755);
        const flags = Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION;
        Gio.File.new_for_path(this._path).replace_contents_bytes_async(new GLib.Bytes(bytes),
            null, false, flags, cancellable, (file, res) => {
                try {
                    file.replace_contents_finish(res);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`Vitals: could not save ${this._path}: ${e.message}`);
                }
                if (this._cancellable === cancellable)
                    this._cancellable = null;
            });
    }

    delete() {
        this._cancelSave();
        GLib.unlink(this._path);
    }
}
