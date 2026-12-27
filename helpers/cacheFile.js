import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const APPEND_FLAGS = Gio.FileCreateFlags.PRIVATE;
const REPLACE_FLAGS = Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION;

/**
 * An append-only log in the Vitals cache directory. Saving adds a block with the new entries.
 * The file is rewritten only when most of it has expired, or when it may be damaged.
 * Failures are only logged: losing a cache is harmless.
 */
export class CacheFile {
    constructor(name) {
        this._path = GLib.build_filenamev([GLib.get_user_cache_dir(), 'vitals', name]);
        this._file = Gio.File.new_for_path(this._path);
        this._reset();
    }

    _reset() {
        this._entries = 0; // in the file, expired ones included
        this._damaged = false;
        this._cancellable = null; // set while an asynchronous write is running
    }

    /** `parse` gets the file contents and returns { entries, intact }. */
    load(parse) {
        let contents;
        try {
            contents = GLib.file_get_contents(this._path)[1];
        } catch (e) {
            return; // nothing saved yet
        }
        const { entries, intact } = parse(contents);
        this._entries = entries;
        this._damaged = !intact;
    }

    /**
     * `serialize` gets whether all live entries are needed or only unsaved ones, and returns
     * { bytes, entries }. Use `sync` for teardown, when there is no later main loop iteration.
     */
    save(liveEntries, serialize, sync = false) {
        if (this._cancellable && !sync)
            return;

        // An interrupted write leaves the file in an unknown state
        const rewrite = this._damaged || this._cancellable !== null || this._entries > 2 * liveEntries;
        this._cancellable?.cancel();
        this._cancellable = null;

        const { bytes, entries } = serialize(rewrite);
        if (entries === 0)
            return;
        this._entries = rewrite ? entries : this._entries + entries;
        this._damaged = false;

        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(this._path), 0o755);
            if (sync)
                this._write(bytes, rewrite);
            else
                this._writeAsync(bytes, rewrite);
        } catch (e) {
            this._writeFailed(e);
        }
    }

    _write(bytes, rewrite) {
        if (rewrite) {
            this._file.replace_contents(bytes, null, false, REPLACE_FLAGS, null);
            return;
        }
        const stream = this._file.append_to(APPEND_FLAGS, null);
        stream.write_all(bytes, null);
        stream.close(null);
    }

    _writeAsync(bytes, rewrite) {
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        const finish = callback => (source, res) => {
            try {
                callback(source, res);
            } catch (e) {
                // A newer save has taken over when the cancellable changed
                if (this._cancellable === cancellable) {
                    this._cancellable = null;
                    this._writeFailed(e);
                }
            }
        };
        const done = () => {
            if (this._cancellable === cancellable)
                this._cancellable = null;
        };

        const data = new GLib.Bytes(bytes);
        if (rewrite) {
            this._file.replace_contents_bytes_async(data, null, false, REPLACE_FLAGS, cancellable,
                finish((file, res) => {
                    file.replace_contents_finish(res);
                    done();
                }));
            return;
        }

        const priority = GLib.PRIORITY_DEFAULT;
        this._file.append_to_async(APPEND_FLAGS, priority, cancellable, finish((file, res) => {
            const stream = file.append_to_finish(res);
            stream.write_bytes_async(data, priority, cancellable, finish((_stream, writeRes) => {
                const written = stream.write_bytes_finish(writeRes);
                stream.close_async(priority, null, finish((_closed, closeRes) => {
                    stream.close_finish(closeRes);
                    if (written !== bytes.length)
                        throw new Error('incomplete write');
                    done();
                }));
            }));
        }));
    }

    _writeFailed(error) {
        this._damaged = true;
        console.warn(`Vitals: could not save ${this._path}: ${error.message}`);
    }

    delete() {
        this._cancellable?.cancel();
        this._reset();
        GLib.unlink(this._path);
    }
}
