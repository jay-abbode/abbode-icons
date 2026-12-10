#!/usr/bin/env python3
"""Upload locally-processed icon files to the right Google Drive folders.

Point it at your ICON LAUNCHPAD folder. It walks the whole folder (subfolders
included) and sends each file to Drive by its type:

  *.ofm  -> the OFM folder
  *.dst  -> the DST folder
  *.png  -> the PNG folder

The important part — it NEVER makes duplicates:

  * New file (name not in the Drive folder yet)      -> uploaded fresh.
  * Replacement (one file with that name exists)      -> that same Drive file is
                                                         OVERWRITTEN in place, so
                                                         its file ID doesn't change
                                                         and the sheet link keeps
                                                         working.
  * Name already duplicated in Drive (2+ copies)      -> SKIPPED with a warning,
                                                         so a pre-existing mess
                                                         isn't made worse. Clean it
                                                         up, then re-run.

Matching is case-insensitive on the full file name (so "Needlepoint.png" and
"needlepoint.png" are treated as the same file).

When Drive drops an upload (a 5xx "Service Unavailable", a rate limit, a lost
connection) the file is sent again, up to 5 tries with a growing pause. A file
that still fails is listed in a FAILED block at the end and the script exits
with code 2, so the run can never look clean with a file missing from Drive.
If 3 files in a row fail every try, Drive is not answering: the rest are not
tried and are listed as not sent. With --force (the PORTAL send) a file that is
skipped because its name is duplicated in Drive counts as not sent as well.

BACKUPS. Before a Drive file is overwritten, the copy Drive holds is saved into
a dated folder under the backup folder (--backup-dir; by default "ICON BACKUPS"
beside the launchpad). One folder per push: a push that failed part-way and is
sent again keeps filling the same folder, and the first copy saved for a file
is the one kept. Nothing is overwritten unless its backup was written first.
  python upload_icons.py --restore "<backup folder>"   # put those files back
A restore saves what it overwrites in the same way, so it can be reversed too.

A file whose bytes are already identical in Drive is not sent again. After each
upload Drive's checksum is compared with the file; a mismatch is sent again.
In a PORTAL send, a name that sits in two dropped folders is sent once when the
copies are identical and not sent at all (listed as not sent) when they differ.

Safe workflow (preview first):
  python upload_icons.py --dry-run     # shows exactly what it would do
  python upload_icons.py               # upload for real

Needs
  google-credentials.json  service account at the repo root, with EDIT
                           (Content Manager) access to the three folders.
  Folder IDs + the launchpad path come from flags, env vars, or .env.local:
     OFM_FOLDER_ID, DST_FOLDER_ID, PNG_FOLDER_ID, LAUNCHPAD_DIR
"""
import argparse
import datetime
import hashlib
import http.client
import json
import os
import random
import re
import sys
import time
from collections import defaultdict
from pathlib import Path

import httplib2
from google.auth import exceptions as google_auth_exceptions
from google.oauth2 import service_account
from googleapiclient.discovery import build
from googleapiclient.http import MediaFileUpload

SCRIPT_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = SCRIPT_DIR.parents[1]
DEFAULT_CREDS = PROJECT_ROOT / "google-credentials.json"
ENV_LOCAL = PROJECT_ROOT / ".env.local"

# Write scope (backfill only reads; uploading needs full drive).
SCOPES = ["https://www.googleapis.com/auth/drive"]
FOLDER_MIME = "application/vnd.google-apps.folder"

# Default launchpad location (override in .env.local with LAUNCHPAD_DIR=...).
DEFAULT_LAUNCHPAD = r"C:\Users\abbod\Dropbox\File Processing (Don't Open)\ICON LAUNCHPAD"

# ext -> (config key for the target folder, upload mime type)
ROUTING = {
    ".ofm": ("ofm", "application/octet-stream"),  # proprietary/opaque: store bytes as-is
    ".dst": ("dst", "application/octet-stream"),
    ".png": ("png", "image/png"),
}
# Files we never upload (OS/office cruft, temp/lock files).
IGNORE_EXACT = {"thumbs.db", "desktop.ini", ".ds_store"}


# A failed upload is sent again before it counts as failed. Drive's 5xx answers,
# rate limits and dropped connections are temporary; each try starts a fresh
# upload of the whole file.
MAX_TRIES = 5
RETRY_STATUSES = {408, 429, 500, 502, 503, 504}
# This many files in a row failing every try means Drive is not answering (or
# the connection is down). The rest are not tried, so a dead connection ends
# the run in a couple of minutes instead of pausing on every file.
GIVE_UP_AFTER = 3
SHOW_MAX = 40  # names listed in the FAILED block before "... and N more"
PERMANENT_OS_ERRORS = (FileNotFoundError, PermissionError, IsADirectoryError, NotADirectoryError)

# Backups of the Drive files a push overwrites (see BACKUPS in the header).
BACKUP_DIRNAME = "ICON BACKUPS"   # default folder, created beside the launchpad
BACKUP_INFO = "backup.json"       # one per dated folder: mode, status, times
BACKUP_INDEX = "files.jsonl"      # one line per saved file, written before the overwrite
BACKUP_CREATED = "created.jsonl"  # files the push added new (nothing to put back)
PROGRESS_EVERY = 200              # a progress line every this many files
MD5_RE = re.compile(r"^[0-9a-f]{32}$")
KIND_MIME = {"ofm": "application/octet-stream", "dst": "application/octet-stream", "png": "image/png"}


class ChecksumMismatch(Exception):
    """Drive's checksum differs from the bytes that were sent or fetched."""


def is_md5(value):
    return isinstance(value, str) and bool(MD5_RE.match(value.lower()))


def same_md5(drive_md5, local_md5):
    """True only when Drive reported a real checksum and it equals ours."""
    return is_md5(drive_md5) and is_md5(local_md5) and drive_md5.lower() == local_md5.lower()


def bytes_md5(data):
    return hashlib.md5(data).hexdigest()


def now_stamp():
    return datetime.datetime.now().isoformat(timespec="seconds")


def http_status(exc):
    """HTTP status carried by a Google API error, or None."""
    try:
        return int(getattr(getattr(exc, "resp", None), "status", None))
    except (TypeError, ValueError):
        return None


def is_temporary(exc):
    """True when sending again can help: Google 5xx / rate limit, or the connection dropped."""
    status = http_status(exc)
    if status is not None:
        if status in RETRY_STATUSES:
            return True
        if status == 403:  # only the rate-limit kind of 403; a permission 403 never recovers
            return "ratelimitexceeded" in str(exc).lower().replace(" ", "")
        return False
    if isinstance(exc, PERMANENT_OS_ERRORS):
        return False
    return isinstance(exc, (OSError, http.client.HTTPException, httplib2.HttpLib2Error,
                            google_auth_exceptions.TransportError, ChecksumMismatch))


def short_reason(exc):
    if isinstance(exc, ChecksumMismatch):
        return str(exc)[:120]
    status = http_status(exc)
    if status is not None:
        # HttpError.reason is Google's own message ("Service Unavailable").
        reason = getattr(exc, "reason", None) or getattr(getattr(exc, "resp", None), "reason", "") or ""
        return f"{status} {str(reason).strip()}".strip()[:120]
    return f"{type(exc).__name__}: {exc}"[:120]


def send_with_retries(name, attempt_once, sleep=None):
    """Run attempt_once(try_number) until it works; return how many tries it took.

    A temporary failure is tried again after a growing pause (about 2, 4, 8,
    16 seconds). A permanent failure, or the last temporary one, is raised.
    """
    sleep = sleep or time.sleep
    for n in range(1, MAX_TRIES + 1):
        try:
            attempt_once(n)
            return n
        except Exception as e:  # noqa: BLE001
            if n == MAX_TRIES or not is_temporary(e):
                raise
            wait = 2 ** n + random.random()
            print(f"  retrying  {name} in {wait:.0f}s (try {n} of {MAX_TRIES} failed: {short_reason(e)})")
            sleep(wait)


def load_env_local(path):
    out = {}
    if path.exists():
        for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip().strip('"').strip("'")
    return out


def load_creds(path):
    if not path.exists():
        sys.exit(f"ERROR: service account creds not found at {path}")
    return service_account.Credentials.from_service_account_file(str(path), scopes=SCOPES)


def is_junk(name):
    low = name.lower()
    return (low in IGNORE_EXACT or name.startswith("~$")
            or name.startswith(".") or name.endswith(".tmp") or name.startswith("$"))


def file_md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def same_path(a, b):
    return os.path.normcase(os.path.realpath(str(a))) == os.path.normcase(os.path.realpath(str(b)))


def scan_local(root, skip_dirs=("portal",), skip_paths=()):
    """Return {ext: [Path, ...]} for the file types we upload.

    Any subfolder named in skip_dirs (default: PORTAL) is skipped, so a normal
    launchpad scan ignores the PORTAL outbox — PORTAL is handled only by the
    edit flow, which points directly at it. Folders listed in skip_paths (the
    backup folder) are never walked either, wherever they sit.
    """
    found = defaultdict(list)
    for dirpath, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d.lower() not in skip_dirs
                   and not any(same_path(os.path.join(dirpath, d), sp) for sp in skip_paths)]
        for fn in files:
            if is_junk(fn):
                continue
            ext = os.path.splitext(fn)[1].lower()
            if ext in ROUTING:
                found[ext].append(Path(dirpath) / fn)
    return found


def list_folder_by_name(drive, folder_id):
    """Walk folder + subfolders. Returns (by_name_lower -> (id, md5, name), dupes set)."""
    name_to = defaultdict(list)
    stack, seen = [folder_id], set()
    while stack:
        fid = stack.pop()
        if fid in seen:
            continue
        seen.add(fid)
        token = None
        while True:
            resp = drive.files().list(
                q=f"'{fid}' in parents and trashed = false",
                fields="nextPageToken, files(id, name, mimeType, md5Checksum)",
                pageSize=1000, pageToken=token,
                supportsAllDrives=True, includeItemsFromAllDrives=True,
            ).execute()
            for f in resp.get("files", []):
                if f["mimeType"] == FOLDER_MIME:
                    stack.append(f["id"])
                else:
                    name_to[f["name"].lower()].append((f["id"], f.get("md5Checksum"), f["name"]))
            token = resp.get("nextPageToken")
            if not token:
                break
    by_name = {n: v[0] for n, v in name_to.items() if len(v) == 1}
    dupes = {n for n, v in name_to.items() if len(v) > 1}
    return by_name, dupes


def default_backup_root(scan_root):
    """ICON BACKUPS beside the launchpad (never inside it, so it is never scanned)."""
    scan_root = Path(scan_root)
    launchpad = scan_root.parent if scan_root.name.lower() == "portal" else scan_root
    return launchpad.parent / BACKUP_DIRNAME


def read_backup_info(folder):
    """backup.json of a dated backup folder, or None."""
    try:
        info = json.loads((Path(folder) / BACKUP_INFO).read_text(encoding="utf-8"))
        return info if isinstance(info, dict) else None
    except Exception:  # noqa: BLE001
        return None


def retry_io(action, tries=5, wait=0.4):
    """Run a local file operation. A file that is locked for a moment (Dropbox
    syncing it, a virus scanner reading it) gets a few more tries before it
    counts as failed."""
    for n in range(1, tries + 1):
        try:
            return action()
        except OSError:
            if n == tries:
                raise
            time.sleep(wait * n)


def write_backup_info(folder, info):
    """Write backup.json whole (beside itself first, then swapped in)."""
    info["updated"] = now_stamp()
    tmp = Path(folder) / (BACKUP_INFO + ".part")
    text = json.dumps(info, indent=1)
    retry_io(lambda: tmp.write_text(text, encoding="utf-8"))
    retry_io(lambda: os.replace(str(tmp), str(Path(folder) / BACKUP_INFO)))


def read_jsonl(path):
    """Lines of a .jsonl file as dicts; a damaged line (a write cut short) is ignored."""
    out = []
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if isinstance(row, dict):
                    out.append(row)
    except OSError:
        pass
    return out


def backup_entries(folder):
    """Saved files of a backup folder, one per Drive file id. The first save of
    an id is the original and wins, unless that file is gone or damaged."""
    folder = Path(folder)
    by_id = {}
    for row in read_jsonl(folder / BACKUP_INDEX):
        fid = row.get("id")
        if not fid or not row.get("file") or not row.get("name"):
            continue
        if fid in by_id and backup_file_ok(folder, by_id[fid]):
            continue
        by_id[fid] = row
    return list(by_id.values())


def backup_file_ok(folder, entry):
    path = Path(folder) / entry["file"]
    try:
        return path.is_file() and file_md5(path) == entry.get("md5")
    except OSError:
        return False


class BackupSession:
    """One dated folder holding the Drive files a push overwrote."""

    def __init__(self, folder, info):
        self.folder = Path(folder)
        self.info = info
        self.saved = {e["id"]: e for e in backup_entries(self.folder)}
        self.checked = set()   # ids whose saved file was verified in this run
        self.lost = set()      # ids whose earlier saved file turned out missing or damaged
        self.added = 0         # files saved in this run
        self.resumed = False   # True when an unfinished backup is being continued

    @classmethod
    def start(cls, root, mode, source, restores=None):
        """Continue the newest unfinished backup of this kind, or open a new one."""
        root = Path(root)
        root.mkdir(parents=True, exist_ok=True)
        for sub in sorted((d for d in root.iterdir() if d.is_dir()), key=lambda d: d.name, reverse=True):
            info = read_backup_info(sub)
            if (info and info.get("status") == "open" and info.get("mode") == mode
                    and info.get("restores") == restores):
                info["runs"] = int(info.get("runs", 1)) + 1
                info["last_run"] = now_stamp()
                session = cls(sub, info)
                session.resumed = True
                session.write_info()
                return session
        stamp = datetime.datetime.now().strftime("%Y-%m-%d_%H-%M-%S")
        folder, n = root / stamp, 1
        while folder.exists():
            n += 1
            folder = root / f"{stamp}_{n}"
        folder.mkdir(parents=True)
        info = {"format": 1, "mode": mode, "status": "open", "started": now_stamp(),
                "last_run": now_stamp(), "source": str(source), "runs": 1}
        if restores:
            info["restores"] = restores
        session = cls(folder, info)
        session.resumed = False
        session.write_info()
        return session

    def write_info(self, **changes):
        self.info.update(changes)
        self.info["files"] = len(self.saved)
        write_backup_info(self.folder, self.info)

    def has(self, file_id):
        """True when this file's original is already saved here and intact."""
        entry = self.saved.get(file_id)
        if entry is None:
            return False
        if file_id not in self.checked:
            if not backup_file_ok(self.folder, entry):
                del self.saved[file_id]
                self.lost.add(file_id)
                return False
            self.checked.add(file_id)
        return True

    def save(self, file_id, name, kind, data):
        """Write the bytes and their index line to disk. Returns only once both are flushed."""
        sub = self.folder / kind
        sub.mkdir(parents=True, exist_ok=True)
        target = sub / name
        if target.exists():   # another Drive file of this name is already saved here: keep both
            target = sub / f"{target.stem} [{file_id}]{target.suffix}"
        tmp = target.with_name(target.name + ".part")

        def write_tmp():
            with open(tmp, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())

        retry_io(write_tmp)
        retry_io(lambda: os.replace(str(tmp), str(target)))
        entry = {"id": file_id, "name": name, "kind": kind, "file": f"{kind}/{target.name}",
                 "md5": bytes_md5(data), "size": len(data), "saved": now_stamp()}
        self._append(BACKUP_INDEX, entry)
        self.saved[file_id] = entry
        self.checked.add(file_id)
        self.added += 1
        return entry

    def note_created(self, file_id, name, kind):
        self._append(BACKUP_CREATED, {"id": file_id, "name": name, "kind": kind, "created": now_stamp()})

    def _append(self, filename, row):
        line = json.dumps(row) + "\n"
        tries = [0]

        def write():
            tries[0] += 1
            with open(self.folder / filename, "a", encoding="utf-8") as f:
                # After a failed try the file can end in half a line: start a fresh one.
                f.write(("\n" if tries[0] > 1 else "") + line)
                f.flush()
                os.fsync(f.fileno())

        retry_io(write)

    def close(self, complete):
        self.write_info(status="complete" if complete else "open")


def confirm_stored(svc, resp, local_md5, file_id, message):
    """After an upload: Drive answers with the checksum of what it stored. If that
    differs from the file, ask Drive for the file's checksum once more before
    calling it a mismatch (the folder listing reads the same field)."""
    got = (resp or {}).get("md5Checksum")
    if not is_md5(got) or got.lower() == str(local_md5).lower():
        return
    file_id = file_id or (resp or {}).get("id")
    if file_id:
        fresh = svc.get(fileId=file_id, fields="md5Checksum", supportsAllDrives=True).execute()
        fresh = (fresh or {}).get("md5Checksum")
        if is_md5(fresh) and fresh.lower() == str(local_md5).lower():
            return
    raise ChecksumMismatch(message)


class BackupFailed(Exception):
    """Drive's current copy of a file could not be saved, so the file was not sent."""

    def __init__(self, cause):
        super().__init__(str(cause))
        self.cause = cause


def fetch_drive_bytes(svc, file_id, listed_md5=None):
    """Download a Drive file's current bytes and check them against Drive's checksum."""
    data = svc.get_media(fileId=file_id, supportsAllDrives=True).execute()
    if isinstance(data, str):
        data = data.encode("latin-1")
    if not isinstance(data, (bytes, bytearray)):
        raise TypeError(f"unexpected download type {type(data).__name__}")
    data = bytes(data)
    got = bytes_md5(data)
    if is_md5(listed_md5) and listed_md5.lower() != got:
        # Either the download is damaged or the file changed since it was listed.
        fresh = svc.get(fileId=file_id, fields="md5Checksum", supportsAllDrives=True).execute()
        fresh = (fresh or {}).get("md5Checksum")
        if is_md5(fresh) and fresh.lower() != got:
            raise ChecksumMismatch("the copy fetched from Drive does not match Drive's checksum")
    return data


def can_write(drive, folder_id):
    """True if the service account may add children to this folder."""
    try:
        meta = drive.files().get(fileId=folder_id, fields="name,capabilities(canAddChildren)",
                                 supportsAllDrives=True).execute()
        return bool(meta.get("capabilities", {}).get("canAddChildren")), meta.get("name", folder_id)
    except Exception as e:  # noqa: BLE001
        return False, f"{folder_id} (error: {e})"


MODE_LABEL = {"portal": "PORTAL send", "launchpad": "normal Add Icons run", "undo": "undo"}


def list_folder_md5(drive, folder_id):
    """Walk folder + subfolders. Returns {file id: md5} for every file in it that is not in the trash."""
    out = {}
    stack, seen = [folder_id], set()
    while stack:
        fid = stack.pop()
        if fid in seen:
            continue
        seen.add(fid)
        token = None
        while True:
            resp = drive.files().list(
                q=f"'{fid}' in parents and trashed = false",
                fields="nextPageToken, files(id, name, mimeType, md5Checksum)",
                pageSize=1000, pageToken=token,
                supportsAllDrives=True, includeItemsFromAllDrives=True,
            ).execute()
            for f in resp.get("files", []):
                if f["mimeType"] == FOLDER_MIME:
                    stack.append(f["id"])
                else:
                    out[f["id"]] = f.get("md5Checksum")
            token = resp.get("nextPageToken")
            if not token:
                break
    return out


def restore_main(args):
    """--restore: put the files saved in one dated backup folder back into Drive.

    Each file goes back into the same Drive file (same id), so sheet links keep
    working. What Drive holds now is saved first, into a backup folder of its
    own, so the restore can be reversed. A file Drive already holds exactly as
    saved is left alone, which makes a restore safe to run again after a failure.
    """
    folder = Path(args.restore)
    info = read_backup_info(folder)
    if info is None:
        sys.exit(f"ERROR: {folder} is not a backup folder (no {BACKUP_INFO} in it).")
    entries = backup_entries(folder)
    created = read_jsonl(folder / BACKUP_CREATED)
    kinds = defaultdict(int)
    for e in entries:
        kinds[e.get("kind", "?")] += 1

    print(f"Backup folder: {folder}")
    print(f"  made {info.get('started', '?')} by a {MODE_LABEL.get(info.get('mode'), info.get('mode'))}"
          f"  (status: {info.get('status', '?')})")
    print(f"  holds {len(entries)} Drive file(s) that push overwrote: "
          f"{kinds.get('ofm', 0)} ofm, {kinds.get('dst', 0)} dst, {kinds.get('png', 0)} png")
    if created:
        print(f"  {len(created)} file(s) were new in that push. They have no earlier copy "
              "and are left as they are.")

    report = {"restored": [], "identical": [], "failed": [], "failed_reasons": {},
              "created": [str(c.get("name", "")) for c in created],
              "backup": str(folder), "undo_backup": None, "mode": info.get("mode")}

    def write_report():
        if args.report_json:
            Path(args.report_json).write_text(json.dumps(report), encoding="utf-8")

    if not entries:
        print("\nNothing to put back.")
        write_report()
        return

    drive = build("drive", "v3", credentials=load_creds(Path(args.creds)),
                  cache_discovery=False)
    svc = drive.files()

    manifest_path = Path(args.manifest) if args.manifest else None
    manifest = {}
    if manifest_path and manifest_path.exists():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001
            manifest = {}

    # Plan: compare each saved file with what Drive holds now.
    plan = {"restore": [], "identical": [], "unusable": []}
    print("\nComparing the saved files with Drive (this can take a moment)...")
    # One listing of the icon folders covers nearly every file. A file that is
    # not in the listing (moved, in the trash, deleted) is asked for by itself.
    listed = {}
    for folder_id in (args.ofm_folder, args.dst_folder, args.png_folder):
        if not folder_id:
            continue
        try:
            listed.update(list_folder_md5(drive, folder_id))
        except Exception as ex:  # noqa: BLE001
            print(f"  (couldn't list Drive folder {folder_id}: {short_reason(ex)}; those files are checked one by one)")
    in_a_row = 0
    asked = 0
    for i, e in enumerate(entries):
        if not backup_file_ok(folder, e):
            plan["unusable"].append((e, "its saved copy is missing or damaged in the backup folder"))
            continue
        if e["id"] in listed:
            if same_md5(listed[e["id"]], e.get("md5")):
                plan["identical"].append(e)
            else:
                plan["restore"].append((e, listed[e["id"]]))
            continue
        asked += 1
        if asked % PROGRESS_EVERY == 0:
            print(f"  ... {i + 1} of {len(entries)} checked")
        box = {}

        def meta_once(_n, e=e, box=box):
            box["meta"] = svc.get(fileId=e["id"], fields="id,name,md5Checksum,trashed",
                                  supportsAllDrives=True).execute()

        try:
            send_with_retries(e["name"], meta_once)
        except Exception as ex:  # noqa: BLE001
            if http_status(ex) == 404:
                plan["unusable"].append((e, "the file is no longer in Drive"))
                in_a_row = 0
                continue
            plan["unusable"].append((e, short_reason(ex)))
            in_a_row = in_a_row + 1 if is_temporary(ex) else 0
            rest = entries[i + 1:]
            if in_a_row >= GIVE_UP_AFTER and rest:
                print(f"  STOPPED   {GIVE_UP_AFTER} files in a row failed all {MAX_TRIES} tries. "
                      f"Not checking the other {len(rest)}.")
                plan["unusable"] += [(e2, "not checked, Drive was not answering") for e2 in rest]
                break
            continue
        in_a_row = 0
        meta = box.get("meta") or {}
        if meta.get("trashed"):
            plan["unusable"].append((e, "the file is in Drive's trash"))
        elif same_md5(meta.get("md5Checksum"), e.get("md5")):
            plan["identical"].append(e)
        else:
            plan["restore"].append((e, meta.get("md5Checksum")))

    print(f"\nSummary: {len(plan['restore'])} to put back, "
          f"{len(plan['identical'])} already as saved (nothing to do), "
          f"{len(plan['unusable'])} cannot be put back.")

    def show(items, label, marker, fmt):
        if not items:
            return
        print(f"\n{label} ({len(items)}):")
        for it in items[:60]:
            print(f"  {marker} " + fmt(it))
        if len(items) > 60:
            print(f"  ... and {len(items) - 60} more")

    show(plan["restore"], "PUT BACK — overwrite in place with the saved copy", "~",
         lambda it: f"{it[0]['name']}  (saved {it[0].get('saved', '?')})")
    show(plan["unusable"], "CANNOT PUT BACK", "!", lambda it: f"{it[0]['name']}  ({it[1]})")

    if args.dry_run:
        print("\nDRY RUN — nothing changed.")
        return

    backup_home = Path(args.backup_dir) if args.backup_dir else folder.parent
    session = [None]  # backup of what this restore overwrites

    def undo_session():
        if session[0] is None:
            session[0] = BackupSession.start(backup_home, "undo", folder, restores=folder.name)
            how = "continuing the unfinished backup" if session[0].resumed else "backup folder"
            print(f"  {how} for what this overwrites: {session[0].folder}")
        return session[0]

    def put_back_once(_n, e, path):
        media = MediaFileUpload(str(path), mimetype=KIND_MIME.get(e.get("kind"), "application/octet-stream"),
                                resumable=True)
        try:
            resp = svc.update(fileId=e["id"], media_body=media, fields="id,md5Checksum",
                              supportsAllDrives=True).execute()
            confirm_stored(svc, resp, e.get("md5", ""), e["id"],
                           "Drive's copy does not match the saved file that was sent")
        finally:
            media.stream().close()

    def save_current(e, drive_md5):
        bk = undo_session()
        if bk.has(e["id"]):
            return
        box = {}

        def fetch_once(_n):
            box["data"] = fetch_drive_bytes(svc, e["id"], drive_md5)

        send_with_retries(e["name"], fetch_once)
        bk.save(e["id"], e["name"], e.get("kind", "ofm"), box["data"])

    restored = []
    failed = [(e["name"], why) for e, why in plan["unusable"]]
    tried_and_failed = 0
    in_a_row = 0
    jobs = plan["restore"]
    for i, (e, drive_md5) in enumerate(jobs):
        path = folder / e["file"]
        try:
            if not args.no_upload_backup:
                try:
                    save_current(e, drive_md5)
                except Exception as ex:  # noqa: BLE001
                    raise BackupFailed(ex) from ex
            tries = send_with_retries(e["name"], lambda n, e=e, path=path: put_back_once(n, e, path))
        except Exception as ex:  # noqa: BLE001
            cause = ex.cause if isinstance(ex, BackupFailed) else ex
            if isinstance(ex, BackupFailed):
                failed.append((e["name"], "not put back: could not save Drive's current copy first ("
                               + short_reason(cause) + ")"))
                print(f"  FAILED    {e['name']}: not put back, the backup of Drive's current copy failed: {cause}")
            else:
                failed.append((e["name"], short_reason(ex)))
                print(f"  FAILED    {e['name']}: {ex}")
            tried_and_failed += 1
            in_a_row = in_a_row + 1 if is_temporary(cause) else 0
            rest = jobs[i + 1:]
            if in_a_row >= GIVE_UP_AFTER and rest:
                print(f"  STOPPED   {GIVE_UP_AFTER} files in a row failed all {MAX_TRIES} tries. "
                      f"Not trying the other {len(rest)}.")
                failed += [(e2["name"], "not tried, Drive was not answering") for e2, _m in rest]
                tried_and_failed += len(rest)
                break
            continue
        in_a_row = 0
        restored.append(e["name"])
        manifest[e["name"].lower()] = e["md5"]
        print(f"  put back  {e['name']}" + (f"  (took {tries} tries)" if tries > 1 else ""))
        if len(jobs) >= 2 * PROGRESS_EVERY and len(restored) % PROGRESS_EVERY == 0:
            print(f"  ... {len(restored)} of {len(jobs)} put back")
    for e in plan["identical"]:
        manifest[e["name"].lower()] = e["md5"]

    if session[0] is not None:
        try:
            session[0].close(complete=not tried_and_failed)
        except Exception as ex:  # noqa: BLE001
            print(f"  (warning: couldn't update {session[0].folder / BACKUP_INFO}: {ex})")
        report["undo_backup"] = str(session[0].folder)

    if manifest_path:
        try:
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        except Exception as ex:  # noqa: BLE001
            print(f"  (warning: couldn't write manifest {manifest_path}: {ex})")

    print(f"\nDone — {len(restored)} put back, {len(plan['identical'])} already as saved, "
          f"{len(failed)} failed.")
    if session[0] is not None and session[0].saved:
        print(f"What this overwrote is saved in: {session[0].folder}")

    if not failed:
        # Everything in this backup is back in Drive: mark it, so the next push
        # opens a new backup instead of adding to this one.
        try:
            info.update(status="restored", restored_at=now_stamp())
            write_backup_info(folder, info)
            if info.get("mode") == "undo" and info.get("restores"):
                # This restore re-applied a push that had been undone, so that
                # push's own backup is what an undo should use again.
                first = folder.parent / str(info["restores"])
                first_info = read_backup_info(first)
                if first_info and first_info.get("status") == "restored":
                    first_info["status"] = "complete"
                    first_info.pop("restored_at", None)
                    write_backup_info(first, first_info)
        except Exception as ex:  # noqa: BLE001
            print(f"  (warning: couldn't mark {folder} as restored: {ex})")

    report.update(restored=restored, identical=[e["name"] for e in plan["identical"]],
                  failed=[name for name, _why in failed],
                  failed_reasons={name: why for name, why in failed})
    write_report()

    if failed:
        print()
        print("!" * 64)
        print(f"  RESTORE FAILED — {len(failed)} file(s) were NOT put back")
        print("  (Drive still has the newer copy of each):")
        for name, why in failed[:SHOW_MAX]:
            print(f"    !! {name}  ({why})")
        if len(failed) > SHOW_MAX:
            print(f"    ... and {len(failed) - SHOW_MAX} more")
        print("  Run the undo again: files already put back are skipped.")
        print("!" * 64)
        sys.exit(2)


def main():
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    env = load_env_local(ENV_LOCAL)
    p.add_argument("--launchpad", default=os.environ.get("LAUNCHPAD_DIR")
                   or env.get("LAUNCHPAD_DIR") or DEFAULT_LAUNCHPAD)
    p.add_argument("--ofm-folder", default=os.environ.get("OFM_FOLDER_ID") or env.get("OFM_FOLDER_ID"))
    p.add_argument("--dst-folder", default=os.environ.get("DST_FOLDER_ID") or env.get("DST_FOLDER_ID"))
    p.add_argument("--png-folder", default=os.environ.get("PNG_FOLDER_ID") or env.get("PNG_FOLDER_ID"))
    p.add_argument("--creds", default=str(DEFAULT_CREDS))
    p.add_argument("--manifest", help="path to the upload manifest (default: <launchpad>/.upload_manifest.json)")
    p.add_argument("--force", action="store_true",
                   help="push every file regardless of the manifest (used by the PORTAL edit flow)")
    p.add_argument("--report-json", help="write a JSON summary of what was uploaded")
    p.add_argument("--dry-run", action="store_true", help="preview only; upload nothing")
    p.add_argument("--backup-dir",
                   help="folder that holds the dated backups of overwritten Drive files "
                        f'(default: "{BACKUP_DIRNAME}" beside the launchpad)')
    p.add_argument("--no-upload-backup", action="store_true",
                   help="overwrite Drive files without saving them first (not recommended)")
    p.add_argument("--restore", metavar="BACKUP_FOLDER",
                   help="put the files saved in this dated backup folder back into Drive")
    args = p.parse_args()

    if args.restore:
        restore_main(args)
        return

    folders = {"ofm": args.ofm_folder, "dst": args.dst_folder, "png": args.png_folder}

    root = Path(args.launchpad)
    if not root.exists():
        print(f"Launchpad folder not found: {root}")
        print("Create it (or set LAUNCHPAD_DIR in .env.local) and drop your processed files inside.")
        return

    backup_home = Path(args.backup_dir) if args.backup_dir else default_backup_root(root)
    backup_root = None if args.no_upload_backup else backup_home

    local = scan_local(root, skip_paths=[backup_home])
    total_local = sum(len(v) for v in local.values())
    print(f"Launchpad: {root}")
    print(f"Found {total_local} file(s) to upload: "
          f"{len(local.get('.ofm', []))} ofm, {len(local.get('.dst', []))} dst, "
          f"{len(local.get('.png', []))} png")
    if not total_local:
        print("Nothing to upload.")
        return

    drive = build("drive", "v3", credentials=load_creds(Path(args.creds)),
                  cache_discovery=False)
    svc = drive.files()

    # Change detection uses a local manifest of each file's last-uploaded md5,
    # NOT Drive's copy — because auto-crop rewrites PNGs in Drive, so the Drive
    # bytes never match the local bytes. Comparing local-to-manifest means a file
    # only counts as "changed" when YOU re-export it.
    manifest_path = Path(args.manifest) if args.manifest else (root / ".upload_manifest.json")
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.exists() else {}
    except Exception:
        manifest = {}
    first_run = not manifest
    if first_run and not args.force:
        print("\nFirst run: adopting the files already in Drive (they won't be re-uploaded);")
        print("only files missing from Drive get uploaded. After this, only files you")
        print("actually re-export will upload.")
    new_manifest = dict(manifest)  # updated as we go; written on apply

    # Plan per type.
    plan = {"new": [], "replace": [], "identical": [], "unchanged": [], "skip_dup": [],
            "conflict": [], "no_folder": []}
    drive_copy = {}  # Drive file id -> (its name in Drive, Drive's md5) for the files to overwrite
    twins = []       # PORTAL names that sit in 2+ dropped folders with identical bytes: sent once
    caps = {}
    print("\nChecking which files are new or changed (this can take a moment)...")
    for ext, paths in sorted(local.items()):
        key, mime = ROUTING[ext]
        folder_id = folders.get(key)
        if not folder_id:
            plan["no_folder"] += [(pp, key) for pp in paths]
            continue
        if folder_id not in caps:
            ok, fname = can_write(drive, folder_id)
            caps[folder_id] = (ok, fname)
        by_name, dupes = list_folder_by_name(drive, folder_id)
        md5s = {pp: file_md5(pp) for pp in paths}
        todo = paths
        if args.force:
            # A PORTAL send can hold one name in more than one dropped folder.
            # Identical copies are one file: send it once. Different copies
            # cannot both be "the" file: send neither and say so.
            groups = defaultdict(list)
            for pp in paths:
                groups[pp.name.lower()].append(pp)
            todo = []
            for pp in paths:
                group = groups[pp.name.lower()]
                if len(group) == 1:
                    todo.append(pp)
                elif pp is not group[0]:
                    continue
                elif len({md5s[q] for q in group}) == 1:
                    todo.append(pp)
                    twins.append((pp, len(group)))
                else:
                    plan["conflict"].append((pp, key, folder_id, group))
        for pp in todo:
            low = pp.name.lower()
            m = md5s[pp]
            in_drive = by_name.get(low)
            if in_drive:
                drive_copy[in_drive[0]] = (in_drive[2], in_drive[1])
            if low in dupes:
                plan["skip_dup"].append((pp, key, folder_id))
            elif args.force:
                # PORTAL flow: push it no matter what (still overwrite in place if it exists).
                if in_drive and same_md5(in_drive[1], m):
                    plan["identical"].append((pp, key, folder_id))          # Drive already holds these bytes
                    new_manifest[low] = m
                elif in_drive:
                    plan["replace"].append((pp, key, folder_id, in_drive[0], mime, m))
                else:
                    plan["new"].append((pp, key, folder_id, mime, m))
            elif manifest.get(low) == m:
                plan["unchanged"].append((pp, key, folder_id))              # already uploaded, unchanged
            elif in_drive:
                if first_run and low not in manifest:
                    plan["unchanged"].append((pp, key, folder_id))          # first run: adopt existing Drive file
                    new_manifest[low] = m
                elif same_md5(in_drive[1], m):
                    plan["identical"].append((pp, key, folder_id))          # Drive already holds these bytes
                    new_manifest[low] = m
                else:
                    plan["replace"].append((pp, key, folder_id, in_drive[0], mime, m))  # re-exported -> overwrite
            else:
                plan["new"].append((pp, key, folder_id, mime, m))           # not in Drive -> upload

    # Report write-permission up front.
    print("\nFolder write access (service account):")
    for fid, (ok, fname) in caps.items():
        print(f"  [{'OK ' if ok else 'NO '}] {fname}")
    blocked = [fname for _fid, (ok, fname) in caps.items() if not ok]

    def line(pp, folder_id):
        return f"{pp.name}  ->  {caps.get(folder_id, (None, folder_id))[1]}"

    def folder_label(path, base):
        rel = os.path.relpath(str(path.parent), str(base))
        return "(top level)" if rel == "." else rel

    print(f"\nSummary: {len(plan['new'])} new, {len(plan['replace'])} changed, "
          f"{len(plan['identical'])} already identical in Drive (not re-sent), "
          f"{len(plan['unchanged'])} unchanged (skipped), "
          f"{len(plan['skip_dup'])} duplicate-name (skipped), "
          f"{len(plan['conflict'])} same name with different contents (skipped).")
    if twins:
        print(f"  {len(twins)} name(s) sit in more than one folder with identical contents: sent once.")
    if plan["replace"]:
        if backup_root:
            print(f"  Each of the {len(plan['replace'])} Drive file(s) is saved before it is overwritten, under:")
            print(f"    {backup_root}")
        else:
            print("  WARNING: --no-upload-backup is set. The overwritten Drive files will NOT be saved.")

    def show(items, label, marker, fmt):
        if not items:
            return
        print(f"\n{label} ({len(items)}):")
        for it in items[:60]:
            print(f"  {marker} " + fmt(it))
        if len(items) > 60:
            print(f"  ... and {len(items) - 60} more")

    show(plan["new"], "NEW", "+", lambda it: line(it[0], it[2]))
    show(plan["replace"], "CHANGED — overwrite in place", "~", lambda it: line(it[0], it[2]))
    show(plan["skip_dup"], "SKIP — already duplicated in Drive, clean up first", "!",
         lambda it: line(it[0], it[2]))
    show(plan["conflict"], "SKIP — same name, different contents; keep one copy, then send again", "!",
         lambda it: f"{it[0].name}  in: " + " | ".join(sorted(folder_label(q, root) for q in it[3])))
    if plan["no_folder"]:
        print(f"\nSKIP — no folder ID configured ({len(plan['no_folder'])}):")
        for pp, key in plan["no_folder"][:20]:
            print(f"  ? {pp.name}  ({key} folder not set)")

    if blocked:
        print("\n*** The service account can't write to: " + ", ".join(blocked))
        print("    Share each of those Drive folders with the service account's client_email")
        print("    (in google-credentials.json) as 'Content Manager', then re-run.")

    if args.dry_run:
        print("\nDRY RUN — nothing uploaded.")
        return
    if blocked:
        sys.exit("Aborting: fix folder sharing above, then re-run.")

    # Apply.
    def ids_named(folder_id, name):
        """IDs of the files with exactly this name sitting directly in the folder."""
        safe = name.replace("\\", "\\\\").replace("'", "\\'")
        resp = svc.list(q=f"'{folder_id}' in parents and name = '{safe}' and trashed = false",
                        fields="files(id)", pageSize=10,
                        supportsAllDrives=True, includeItemsFromAllDrives=True).execute()
        return [f["id"] for f in resp.get("files", [])]

    def check_sent(resp, m, file_id=None):
        confirm_stored(svc, resp, m, file_id, "Drive's copy does not match the file that was sent")

    created_ids = {}  # file name -> id of the Drive file this run created

    def create_once(n, pp, folder_id, mime, m):
        media = MediaFileUpload(str(pp), mimetype=mime, resumable=True)
        try:
            if n > 1:
                # An earlier try may have created the file before its answer got
                # lost. Overwrite that one rather than making a second copy.
                ids = ids_named(folder_id, pp.name)
                if len(ids) > 1:
                    raise RuntimeError("2+ copies of this name are now in the Drive folder; clean up, then re-run")
                if len(ids) == 1:
                    resp = svc.update(fileId=ids[0], media_body=media, fields="id,md5Checksum",
                                      supportsAllDrives=True).execute()
                    created_ids[pp.name] = ids[0]
                    check_sent(resp, m, ids[0])
                    return
            resp = svc.create(body={"name": pp.name, "parents": [folder_id]},
                              media_body=media, fields="id,md5Checksum",
                              supportsAllDrives=True).execute()
            created_ids[pp.name] = (resp or {}).get("id")
            check_sent(resp, m, created_ids[pp.name])
        finally:
            media.stream().close()

    def replace_once(n, pp, file_id, mime, m):
        media = MediaFileUpload(str(pp), mimetype=mime, resumable=True)
        try:
            resp = svc.update(fileId=file_id, media_body=media, fields="id,md5Checksum",
                              supportsAllDrives=True).execute()
            check_sent(resp, m, file_id)
        finally:
            media.stream().close()

    session = [None]  # the dated backup folder of this push, opened at the first change to Drive

    def backup_session():
        if session[0] is None:
            session[0] = BackupSession.start(backup_root, "portal" if args.force else "launchpad", root)
            how = "continuing the unfinished backup" if session[0].resumed else "backup folder"
            print(f"  {how}: {session[0].folder}")
        return session[0]

    def save_drive_copy(pp, file_id, kind):
        """Save what Drive holds for this file before it is overwritten."""
        name, listed_md5 = drive_copy.get(file_id, (pp.name, None))
        bk = backup_session()
        if bk.has(file_id):
            return  # the original was saved by an earlier, unfinished send of this push
        if file_id in bk.lost:
            print(f"  (warning: the copy of {name} saved by an earlier send is missing or damaged in "
                  "the backup folder; saving what Drive holds now instead)")
        box = {}

        def fetch_once(_n):
            box["data"] = fetch_drive_bytes(svc, file_id, listed_md5)

        send_with_retries(pp.name, fetch_once)
        bk.save(file_id, name, kind, box["data"])

    if backup_root and plan["replace"]:
        # Open the backup folder before anything is sent: if it cannot be
        # written, no Drive file is touched.
        try:
            backup_session()
        except Exception as e:  # noqa: BLE001
            print()
            print("!" * 64)
            print("  UPLOAD NOT STARTED — the backup folder could not be opened:")
            print(f"    {backup_root}")
            print(f"    ({type(e).__name__}: {e})")
            print("  Nothing was sent to Drive. Fix the folder (or BACKUP_DIR), then run it again.")
            print("!" * 64)
            sys.exit(2)

    jobs = [("uploaded", pp, m, key, None,
             lambda n, pp=pp, folder_id=folder_id, mime=mime, m=m: create_once(n, pp, folder_id, mime, m))
            for pp, key, folder_id, mime, m in plan["new"]]
    jobs += [("replaced", pp, m, key, file_id,
              lambda n, pp=pp, file_id=file_id, mime=mime, m=m: replace_once(n, pp, file_id, mime, m))
             for pp, key, _folder_id, file_id, mime, m in plan["replace"]]

    uploaded, replaced, failed = [], [], []
    in_a_row = 0  # files in a row that failed every try with a temporary error
    for i, (verb, pp, m, kind, file_id, attempt) in enumerate(jobs):
        try:
            if verb == "replaced" and backup_root:
                try:
                    save_drive_copy(pp, file_id, kind)
                except Exception as e:  # noqa: BLE001
                    raise BackupFailed(e) from e
            tries = send_with_retries(pp.name, attempt)
        except Exception as e:  # noqa: BLE001
            cause = e.cause if isinstance(e, BackupFailed) else e
            if isinstance(e, BackupFailed):
                failed.append((pp.name, "not sent: could not save Drive's current copy first ("
                               + short_reason(cause) + ")"))
                print(f"  FAILED    {pp.name}: not sent, the backup of Drive's current copy failed: {cause}")
            else:
                failed.append((pp.name, short_reason(e)))
                print(f"  FAILED    {pp.name}: {e}")
            in_a_row = in_a_row + 1 if is_temporary(cause) else 0
            rest = jobs[i + 1:]
            if in_a_row >= GIVE_UP_AFTER and rest:
                print(f"  STOPPED   {GIVE_UP_AFTER} files in a row failed all {MAX_TRIES} tries. "
                      f"Not trying the other {len(rest)}.")
                failed += [(job[1].name, "not tried, Drive was not answering") for job in rest]
                break
            continue
        in_a_row = 0
        (uploaded if verb == "uploaded" else replaced).append(pp.name)
        new_manifest[pp.name.lower()] = m
        print(f"  {verb}  {pp.name}" + (f"  (took {tries} tries)" if tries > 1 else ""))
        if verb == "uploaded" and backup_root:
            try:
                backup_session().note_created(created_ids.get(pp.name), pp.name, kind)
            except Exception as e:  # noqa: BLE001
                print(f"  (warning: couldn't note {pp.name} as new in the backup folder: {e})")
        done = len(uploaded) + len(replaced)
        if len(jobs) >= 2 * PROGRESS_EVERY and done % PROGRESS_EVERY == 0:
            print(f"  ... {done} of {len(jobs)} sent")

    if session[0] is not None:
        try:
            session[0].close(complete=not failed)
        except Exception as e:  # noqa: BLE001
            print(f"  (warning: couldn't update {session[0].folder / BACKUP_INFO}: {e})")

    # Save the manifest (adopted first-run files + everything we just uploaded).
    try:
        manifest_path.write_text(json.dumps(new_manifest), encoding="utf-8")
    except Exception as e:  # noqa: BLE001
        print(f"  (warning: couldn't write manifest {manifest_path}: {e})")

    print(f"\nDone — {len(uploaded)} uploaded, {len(replaced)} replaced, "
          f"{len(plan['unchanged'])} unchanged, {len(plan['identical'])} already identical in Drive, "
          f"{len(plan['skip_dup'])} skipped (dupes), "
          f"{len(failed)} failed.")
    if session[0] is not None and session[0].saved:
        print(f"Backup of the {len(session[0].saved)} overwritten Drive file(s): {session[0].folder}")

    # Every file of this run that did not reach Drive, with the reason.
    not_sent = list(failed)
    if args.force:
        # A PORTAL send is a set of files that must all arrive. One the script
        # will not send counts as not sent too, so it is never filed away as done.
        not_sent += [(pp.name, "2+ files with this name are in the Drive folder; remove the extra, then send again")
                     for pp, _k, _f in plan["skip_dup"]]
        not_sent += [(pp.name, "this name is in " + str(len(group)) + " folders with different contents ("
                      + " | ".join(sorted(folder_label(q, root) for q in group)) + "); keep one copy, then send again")
                     for pp, _k, _f, group in plan["conflict"]]
        not_sent += [(pp.name, f"no {key.upper()} folder ID is set") for pp, key in plan["no_folder"]]

    if args.report_json:
        # icon names (no extension) of PNGs that changed — so the runner can crop them.
        # A PNG found already in Drive with this content counts too: before this
        # check existed it was sent again, and cropped.
        png_names = [os.path.splitext(n)[0]
                     for n in (uploaded + replaced + [it[0].name for it in plan["identical"]])
                     if n.lower().endswith(".png")]
        Path(args.report_json).write_text(json.dumps({
            "uploaded": uploaded, "replaced": replaced,
            "identical": [it[0].name for it in plan["identical"]],
            "failed": [name for name, _why in not_sent],
            "failed_reasons": {name: why for name, why in not_sent},
            "skipped_dupes": [pp.name for pp, _k, _f in plan["skip_dup"]],
            "conflicts": [it[0].name for it in plan["conflict"]],
            "png_icons": png_names,
            "backup": str(session[0].folder) if session[0] is not None else None,
            "backup_files": len(session[0].saved) if session[0] is not None else 0,
        }), encoding="utf-8")

    # Hard-fail gate: a file that did not reach Drive fails the run loudly.
    if not_sent:
        print()
        print("!" * 64)
        print(f"  UPLOAD FAILED — {len(not_sent)} file(s) did NOT reach Drive")
        print("  (Drive still has the previous copy of each, if there was one):")
        for name, why in not_sent[:SHOW_MAX]:
            print(f"    !! {name}  ({why})")
        if len(not_sent) > SHOW_MAX:
            print(f"    ... and {len(not_sent) - SHOW_MAX} more")
        print("  They are still marked as not uploaded. Send them again.")
        print("!" * 64)
        sys.exit(2)


if __name__ == "__main__":
    main()
