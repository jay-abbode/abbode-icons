#!/usr/bin/env python3
"""
Abbode Icon Library — Add Icons (one command runs all three steps)
==================================================================

Every time you add new icons you normally run three scripts. This runs them
for you, in the right order, from a single command:

  1. Upload      sends your locally-processed files from ICON LAUNCHPAD to the
                 right Drive folders (overwrites in place, never duplicates).
  2. Backfill    links the new OFM / DST / PNG files into the MASTER sheet
                 (fills only blank cells, matched by icon name).
  3. Color stops reads the as-sewn color sequence out of each OFM in the push
                 and writes Color Stops + Thread Colors for exactly those
                 icons. Re-sent OFMs are recomputed (overwritten), so an edit
                 refreshes its sequence in the same push. Also refreshes the
                 whole-catalog CSV at scripts/ofm_colormap/output/
                 color_stops.csv (COLOR_STOPS_CSV in .env.local to move it).
                 Apply runs only.
  4. Auto-crop   trims empty space around the catalog PNGs in Drive
                 (in place; originals backed up locally first).
  5. Auto-tag    generates thematic tags for any icon missing from tags.csv
                 and appends them (so new icons are never left untagged).
  6. Tags        writes the MASTER "Tags" column from tags.csv for search.

Order matters: upload runs first so the files exist in Drive, backfill links
them, color stops reads those just-linked OFMs, auto-crop trims the new/changed
PNGs, and auto-tag runs before the tags write so new rows reach the sheet in
the same run.

A file Drive refuses (a 5xx "Service Unavailable", a rate limit, a dropped
connection) is sent again by the upload step, up to 5 tries. If it still does
not go through, the run ends as RUN FAILED. In the PORTAL flow the files that
did upload are filed away as usual and the ones that did not STAY IN PORTAL, so
running the send again sends just those. The same goes for a PORTAL file the
upload step skips because its name is duplicated in Drive.

BACKUPS + UNDO. Before the upload step overwrites a Drive file it saves the
copy Drive holds into a dated folder under ICON BACKUPS (beside ICON LAUNCHPAD;
set BACKUP_DIR in .env.local to move it). One folder per push. To put a push
back:
  python add_icons.py --undo            # preview: which backup, how many files
  python add_icons.py --undo --apply    # the last push: Drive, the launchpad
                                        # copies and those icons' Color Stops
  python add_icons.py --undo-from "<backup folder name>" --apply   # another one
An undo saves what it overwrites the same way, so it can be reversed.

After a PORTAL send each file replaces the old copy of the same name wherever
that copy sits under NEW OFM / NEW DST (subfolders included). A name with no
copy yet goes in loose, as before.

SAFE BY DEFAULT. With no flags this previews all three (a dry run) and writes
nothing. Add --apply to actually make changes; you're asked to confirm once.

Typical use
  cd scripts/add_icons
  python add_icons.py            # preview everything, no changes
  python add_icons.py --apply    # do it for real

Speed: on a real run, auto-crop only touches the PNGs that backfill just linked,
so you're not re-downloading all ~700 icons every time. Pass --crop-all to force
a full re-crop of the whole catalog.

Where settings come from (checked in this order): a command-line flag, then an
environment variable, then the repo-root .env.local file. Put the values you
reuse in .env.local once and the bare command above is all you need:

  GOOGLE_SHEET_ID=...     (already there)
  OFM_FOLDER_ID=...       Drive folder holding the .ofm files
  DST_FOLDER_ID=...       Drive folder holding the .dst files
  PNG_FOLDER_ID=...       Drive folder holding the .png files

Needs: google-credentials.json at the repo root — a service account with Edit
access to the sheet and to those Drive folders (the same file the other scripts
use).
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = SCRIPT_DIR.parent.parent
DEFAULT_CREDS = PROJECT_ROOT / "google-credentials.json"
ENV_LOCAL = PROJECT_ROOT / ".env.local"

BACKFILL = PROJECT_ROOT / "scripts" / "backfill_blanks" / "backfill_blanks.py"
ENSURE = PROJECT_ROOT / "scripts" / "ensure_rows" / "ensure_rows.py"
CROP = PROJECT_ROOT / "scripts" / "crop_pngs" / "crop_pngs.py"
TAGS = PROJECT_ROOT / "scripts" / "icon_tags" / "populate_tags.py"
AUTOTAG = PROJECT_ROOT / "scripts" / "icon_tags" / "autotag_new.py"
UPLOAD = PROJECT_ROOT / "scripts" / "upload_icons" / "upload_icons.py"
COLORMAP = PROJECT_ROOT / "scripts" / "ofm_colormap" / "ofm_colormap.py"
DEFAULT_LAUNCHPAD = r"C:\Users\abbod\Dropbox\File Processing (Don't Open)\ICON LAUNCHPAD"
# Subfolders of the launchpad, used by the PORTAL edit flow.
PORTAL_SUBDIR = "PORTAL"          # the edit outbox (empty until you send a change)
LOCAL_PNG_OFM_SUBDIR = "NEW OFM"  # where PNGs + OFMs are filed after sending
LOCAL_DST_SUBDIR = "NEW DST"      # where DSTs are filed after sending
UPLOAD_EXTS = {".ofm", ".dst", ".png"}
# Dated backups of the Drive files a push overwrites (written by the upload step).
BACKUP_SUBDIR = "ICON BACKUPS"    # created beside the launchpad, never inside it
BACKUP_INFO = "backup.json"
BACKUP_INDEX = "files.jsonl"
BACKUP_CREATED = "created.jsonl"
MODE_LABEL = {"portal": "PORTAL send", "launchpad": "normal Add Icons run", "undo": "undo"}
DEFAULT_CSV = PROJECT_ROOT / "scripts" / "icon_tags" / "tags.csv"

BAR = "=" * 66


# ── config helpers ──────────────────────────────────────────────────────────

def load_env_local(path: Path) -> dict:
    """Parse simple KEY=VALUE lines from .env.local (quotes stripped)."""
    out: dict = {}
    if not path.exists():
        return out
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        out[k.strip()] = v.strip().strip('"').strip("'")
    return out


def resolve(name: str, cli_value, env_local: dict, default=None):
    """CLI flag > real env var > .env.local > default."""
    if cli_value:
        return cli_value
    if os.environ.get(name):
        return os.environ[name]
    if env_local.get(name):
        return env_local[name]
    return default


def _fmt(argv: list[str]) -> str:
    """Human-readable command line (quote args with spaces, for display only)."""
    return " ".join(f'"{a}"' if " " in a else a for a in argv)


# ── command builders (pure — easy to test) ──────────────────────────────────

def build_backfill(cfg: dict, report_path: str | None) -> list[str]:
    argv = [cfg["python"], str(BACKFILL),
            "--sheet-id", cfg["sheet_id"], "--creds", cfg["creds"], "--tab", cfg["tab"]]
    for flag, key in (("--ofm-folder", "ofm"), ("--dst-folder", "dst"), ("--png-folder", "png")):
        if cfg.get(key):
            argv += [flag, cfg[key]]
    if report_path:
        argv += ["--report-json", report_path]
    if not cfg["apply"]:
        argv.append("--dry-run")
    return argv


def build_ensure_rows(cfg: dict, names_file: str) -> list[str]:
    argv = [cfg["python"], str(ENSURE),
            "--sheet-id", cfg["sheet_id"], "--creds", cfg["creds"], "--tab", cfg["tab"],
            "--names-file", names_file,
            "--status", cfg["new_status"], "--colorvar", cfg["new_colorvar"]]
    if not cfg["apply"]:
        argv.append("--dry-run")
    return argv


def build_crop(cfg: dict, only_file: str | None) -> list[str]:
    argv = [cfg["python"], str(CROP), "--sheet-id", cfg["sheet_id"], "--creds", cfg["creds"]]
    if cfg["apply"]:
        argv.append("--apply")
    if only_file:
        argv += ["--only-file", only_file]
    if cfg.get("limit"):
        argv += ["--limit", str(cfg["limit"])]
    if cfg.get("padding") is not None:
        argv += ["--padding", str(cfg["padding"])]
    if cfg.get("no_backup"):
        argv.append("--no-backup")
    if cfg.get("backup_root"):
        argv += ["--backup-root", cfg["backup_root"]]
    return argv


def build_upload(cfg: dict, report_path: str | None,
                 launchpad: str | None = None, force: bool = False,
                 manifest: str | None = None) -> list[str]:
    argv = [cfg["python"], str(UPLOAD),
            "--launchpad", launchpad or cfg["launchpad"], "--creds", cfg["creds"]]
    if cfg["ofm"]:
        argv += ["--ofm-folder", cfg["ofm"]]
    if cfg["dst"]:
        argv += ["--dst-folder", cfg["dst"]]
    if cfg["png"]:
        argv += ["--png-folder", cfg["png"]]
    if manifest:
        argv += ["--manifest", manifest]
    if cfg.get("backup_dir"):
        argv += ["--backup-dir", cfg["backup_dir"]]
    if force:
        argv.append("--force")
    if report_path:
        argv += ["--report-json", report_path]
    if not cfg["apply"]:
        argv.append("--dry-run")
    return argv


def build_restore(cfg: dict, folder: str, report_path: str | None, manifest: str) -> list[str]:
    """Upload step in restore mode: put one backup folder's files back into Drive."""
    argv = [cfg["python"], str(UPLOAD), "--restore", folder, "--creds", cfg["creds"],
            "--backup-dir", cfg["backup_dir"], "--manifest", manifest]
    for flag, key in (("--ofm-folder", "ofm"), ("--dst-folder", "dst"), ("--png-folder", "png")):
        if cfg.get(key):
            argv += [flag, cfg[key]]
    if report_path:
        argv += ["--report-json", report_path]
    if not cfg["apply"]:
        argv.append("--dry-run")
    return argv


def build_colormap(cfg: dict, names_file: str) -> list[str]:
    argv = [cfg["python"], str(COLORMAP),
            "--sheet-id", cfg["sheet_id"], "--creds", cfg["creds"], "--tab", cfg["tab"],
            "--only-names-file", names_file,
            "--csv-out", cfg["stops_csv"]]
    if not cfg["apply"]:
        argv.append("--dry-run")
    return argv


def _icon_name(fname: str) -> str:
    """Filename -> icon name (strips SMALL/MEDIUM/LARGE + extension). Imported
    from ensure-rows lazily so the derivation lives in exactly one place."""
    ens_dir = str(PROJECT_ROOT / "scripts" / "ensure_rows")
    if ens_dir not in sys.path:
        sys.path.insert(0, ens_dir)
    from ensure_rows import name_from_filename
    return name_from_filename(fname)


def read_ofm_icons(path: str) -> list[str]:
    """Icon names whose OFM was uploaded/replaced this run, or was found already
    in Drive with this content (from the upload report)."""
    try:
        d = json.loads(Path(path).read_text(encoding="utf-8"))
        files = (list(d.get("uploaded", [])) + list(d.get("replaced", []))
                 + list(d.get("identical", [])))
        return sorted({_icon_name(str(n)) for n in files if str(n).lower().endswith(".ofm")})
    except Exception:
        return []


def build_autotag(cfg: dict) -> list[str]:
    argv = [cfg["python"], str(AUTOTAG),
            "--sheet-id", cfg["sheet_id"], "--creds", cfg["creds"],
            "--tab", cfg["tab"], "--csv", cfg["csv"]]
    if not cfg["apply"]:
        argv.append("--dry-run")
    return argv


def build_tags(cfg: dict) -> list[str]:
    argv = [cfg["python"], str(TAGS),
            "--sheet-id", cfg["sheet_id"], "--creds", cfg["creds"],
            "--tab", cfg["tab"], "--csv", cfg["csv"]]
    if cfg.get("overwrite"):
        argv.append("--overwrite")
    if not cfg["apply"]:
        argv.append("--dry-run")
    return argv


def portal_files(portal_dir: Path) -> list[Path]:
    """Uploadable files sitting in PORTAL (top level + subfolders)."""
    out = []
    if not portal_dir.exists():
        return out
    for dp, _dirs, files in os.walk(portal_dir):
        for fn in files:
            if fn.startswith(("~$", ".")) or fn.lower() in ("thumbs.db", "desktop.ini"):
                continue
            if os.path.splitext(fn)[1].lower() in UPLOAD_EXTS:
                out.append(Path(dp) / fn)
    return out


def _same_path(a, b) -> bool:
    return os.path.normcase(os.path.realpath(str(a))) == os.path.normcase(os.path.realpath(str(b)))


def local_copies(roots, skip_dirs=()) -> dict[str, list[Path]]:
    """lower-case file name -> every copy of it under the filing folders
    (NEW OFM / NEW DST and their subfolders). PORTAL and the backup folder are
    never walked."""
    found: dict[str, list[Path]] = {}
    walked: set[str] = set()
    for root in roots:
        if not Path(root).is_dir():
            continue
        for dp, dirs, files in os.walk(root):
            here = os.path.normcase(os.path.realpath(dp))
            if here in walked:  # the filing folders overlap: walk each folder once
                dirs[:] = []
                continue
            walked.add(here)
            dirs[:] = [d for d in dirs
                       if not any(_same_path(os.path.join(dp, d), sk) for sk in skip_dirs)]
            for fn in files:
                if os.path.splitext(fn)[1].lower() in UPLOAD_EXTS:
                    found.setdefault(fn.lower(), []).append(Path(dp) / fn)
    return found


def _retry_io(action, tries: int = 5, wait: float = 0.4):
    """Run a file operation. A file that is locked for a moment (Dropbox syncing,
    antivirus) gets a few more tries before it counts as failed."""
    for n in range(1, tries + 1):
        try:
            return action()
        except OSError:
            if n == tries:
                raise
            time.sleep(wait * n)


def put_file(src: Path, targets: list[Path]) -> None:
    """Write src over every target. Each target is written beside itself first
    and swapped in whole, so a target is never left half-written."""
    for target in targets:
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_name(target.name + ".filing~")
        try:
            _retry_io(lambda: shutil.copy2(str(src), str(tmp)))
            _retry_io(lambda: os.replace(str(tmp), str(target)))
        finally:
            if tmp.exists():
                try:
                    tmp.unlink()
                except OSError:
                    pass


def place_files(items: list[tuple[Path, str]], png_ofm_dir: Path, dst_dir: Path,
                skip_dirs=(), move: bool = True, verb: str = "file away") -> tuple[int, int, int]:
    """Put each (source file, file name) into the launchpad.

    The file replaces the old copy of that name wherever it sits under NEW OFM /
    NEW DST, subfolders included, and every copy if there are several, so the
    folder layout is kept and no older copy is left behind for a later run to
    send. A name with no copy yet goes loose into NEW OFM (png, ofm) or NEW DST
    (dst). With move=True the source is removed once every copy is written.
    Returns (files placed, of those: replaced an existing copy, could not be placed)."""
    png_ofm_dir.mkdir(parents=True, exist_ok=True)
    dst_dir.mkdir(parents=True, exist_ok=True)
    have = local_copies([png_ofm_dir, dst_dir], skip_dirs)
    placed = in_place = failed = 0
    for src, name in items:
        low = name.lower()
        targets = [t for t in have.get(low, []) if not _same_path(t, src)]
        replacing = bool(targets)
        if not targets:
            targets = [(dst_dir if low.endswith(".dst") else png_ofm_dir) / name]
        try:
            put_file(src, targets)
            if move:
                _retry_io(lambda: os.remove(str(src)))
        except Exception as e:  # noqa: BLE001
            failed += 1
            print(f"  couldn't {verb} {name}: {e}")
            continue
        have[low] = targets
        placed += 1
        in_place += 1 if replacing else 0
    return placed, in_place, failed


def file_away(files: list[Path], png_ofm_dir: Path, dst_dir: Path,
              left_in_portal: int = 0, skip_dirs=()) -> int:
    """File each sent PORTAL file into the launchpad (see place_files): it
    replaces the old copy wherever that sits under NEW OFM / NEW DST, or goes in
    loose when there is none. Leaves PORTAL empty, unless some files did not
    upload: those are not passed in and stay in PORTAL. Returns how many files
    could not be filed; those stay in PORTAL too."""
    moved, in_place, failed = place_files([(pp, pp.name) for pp in files],
                                          png_ofm_dir, dst_dir, skip_dirs, move=True)
    tail = (f"{left_in_portal} file(s) that did not upload stay in PORTAL."
            if left_in_portal else "PORTAL is clear.")
    print(f"  Filed away {moved} file(s) into the launchpad; {tail}"
          + (f" ({failed} couldn't be moved.)" if failed else ""))
    if moved:
        print(f"  {in_place} replaced the old copy where it sat; "
              f"{moved - in_place} had no copy yet and went in loose.")
    return failed


def read_json(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except Exception:
        return None


def backup_rows(folder: Path) -> list[dict]:
    """Files saved in a backup folder, one per Drive file (the first save of a
    file is the original)."""
    rows: dict[str, dict] = {}
    try:
        with open(folder / BACKUP_INDEX, encoding="utf-8") as f:
            for line in f:
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if not (isinstance(row, dict) and row.get("id") and row.get("file") and row.get("name")):
                    continue
                kept = rows.get(row["id"])
                if kept is None or not (folder / kept["file"]).is_file():
                    rows[row["id"]] = row
    except OSError:
        pass
    return list(rows.values())


def list_backups(root: Path) -> list[dict]:
    """Dated backup folders under the backup folder, newest push first."""
    out = []
    if root.is_dir():
        for sub in root.iterdir():
            info = read_json(sub / BACKUP_INFO) if sub.is_dir() else None
            if isinstance(info, dict):
                out.append({"folder": sub, "info": info})
    out.sort(key=lambda b: (str(b["info"].get("last_run") or b["info"].get("started") or ""),
                            b["folder"].name), reverse=True)
    return out


def describe_backup(b: dict) -> str:
    info = b["info"]
    n = len(backup_rows(b["folder"]))
    return (f"{b['folder'].name}   {MODE_LABEL.get(info.get('mode'), info.get('mode'))}, "
            f"{n} file(s), {info.get('status', '?')}")


def read_failed_uploads(path: str) -> list[tuple[str, str]]:
    """(file name, reason) for each file the upload step could not get into
    Drive, from its report."""
    try:
        d = json.loads(Path(path).read_text(encoding="utf-8"))
        why = d.get("failed_reasons") or {}
        return [(str(n), str(why.get(n, ""))) for n in d.get("failed", [])]
    except Exception:
        return []


def read_png_icons(path: str) -> list[str]:
    try:
        d = json.loads(Path(path).read_text(encoding="utf-8"))
        return list(d.get("png_icons", []))
    except Exception:
        return []


# ── undo ────────────────────────────────────────────────────────────────────

def run_undo(args, cfg: dict, local_png_ofm: Path, local_dst: Path, portal_dir: Path,
             backup_dir: Path, shared_manifest: str) -> None:
    """Put the files a push overwrote back: in Drive (same file ids), in the
    launchpad, and recompute Color Stops for the icons whose OFM went back."""
    backups = list_backups(backup_dir)
    explicit = bool(args.undo_from)
    target = None
    if explicit:
        cand = Path(args.undo_from)
        if not (cand.is_absolute() and cand.is_dir()):
            cand = backup_dir / args.undo_from
        info = read_json(cand / BACKUP_INFO)
        if not isinstance(info, dict):
            sys.exit(f"ERROR: {cand} is not a backup folder (no {BACKUP_INFO} in it).")
        target = {"folder": cand, "info": info}
    else:
        pushes = [b for b in backups if b["info"].get("mode") in ("portal", "launchpad")]
        target = pushes[0] if pushes else None

    print(f"\n{BAR}\n  UNDO — {'APPLY (writes changes)' if args.apply else 'DRY RUN (preview only)'}\n{BAR}")
    print(f"  Backups in  : {backup_dir}")
    if target is None:
        sys.exit("No backup of a push was found there — nothing to undo.")
    folder, info = target["folder"], target["info"]
    rows = backup_rows(folder)
    kinds = {k: sum(1 for r in rows if r.get("kind") == k) for k in ("ofm", "dst", "png")}
    print(f"  Using       : {folder.name}")
    print(f"  Made        : {info.get('started', '?')} by a {MODE_LABEL.get(info.get('mode'), info.get('mode'))}"
          f" (status: {info.get('status', '?')})")
    print(f"  Holds       : {len(rows)} Drive file(s) that push overwrote "
          f"({kinds['ofm']} ofm, {kinds['dst']} dst, {kinds['png']} png)")
    others = [b for b in backups if not _same_path(b["folder"], folder)]
    if others:
        print(f"  Other backups ({len(others)}), newest first:")
        for b in others[:6]:
            print(f"      {describe_backup(b)}")
        if len(others) > 6:
            print(f"      ... and {len(others) - 6} more")
        print('  To use one of those: add  --undo-from "<its folder name>"')

    if info.get("status") == "restored" and not explicit:
        sys.exit(f"\nThat push was already put back ({info.get('restored_at', '?')}) — nothing to undo.")
    if not rows:
        sys.exit("\nThat push overwrote nothing (it only added new files) — nothing to put back.")

    do_colormap = not args.skip_color_stops and COLORMAP.exists()
    if args.apply:
        print("\nAPPLY MODE — this overwrites those files in Drive and in the launchpad with the saved copies.")
        if input("Type 'yes' to put them back: ").strip().lower() != "yes":
            sys.exit("Aborted — nothing changed.")

    child_env = os.environ.copy()
    child_env["GOOGLE_SHEET_ID"] = cfg["sheet_id"]
    child_env["GOOGLE_SHEET_TAB"] = cfg["tab"]
    tmpdir = tempfile.mkdtemp(prefix="add_icons_undo_")
    report_path = os.path.join(tmpdir, "restore_report.json")
    results: list[tuple[str, str]] = []

    # 1) Drive
    drive_status = run_step("Put the saved files back in Drive",
                            build_restore(cfg, str(folder), report_path if args.apply else None,
                                          shared_manifest), child_env)
    results.append(("Drive", drive_status))

    not_back: list[tuple[str, str]] = []
    report = None
    if args.apply:
        report = read_json(report_path)
        if not isinstance(report, dict):
            report = {}
        why = report.get("failed_reasons") or {}
        not_back = [(str(n), str(why.get(n, ""))) for n in report.get("failed", [])]
        back = {str(n).lower() for n in list(report.get("restored", [])) + list(report.get("identical", []))}

        # 2) Launchpad: the same saved copies replace the local ones.
        print(f"\n{BAR}\n  PUTTING THE SAVED COPIES BACK IN THE LAUNCHPAD\n{BAR}")
        items = [(folder / r["file"], r["name"]) for r in rows if r["name"].lower() in back]
        placed, in_place, bad = place_files(items, local_png_ofm, local_dst,
                                            skip_dirs=(portal_dir, backup_dir), move=False,
                                            verb="put back")
        print(f"  Put back {placed} file(s) in the launchpad"
              + (f" ({bad} couldn't be written)." if bad else "."))
        if placed:
            print(f"  {in_place} replaced the copy where it sat; "
                  f"{placed - in_place} had no copy there and went in loose.")
        results.append(("Launchpad", "ok" if not bad else f"FAILED ({bad} not written)"))

        # 3) Color stops for the icons whose OFM went back.
        ofm_icons = sorted({_icon_name(r["name"]) for r in rows
                            if r["name"].lower() in back and r["name"].lower().endswith(".ofm")})
        if not do_colormap:
            print("\n=== Color stops: SKIPPED ===")
            results.append(("Color stops", "skipped"))
        elif not ofm_icons:
            print("\n=== Color stops: nothing to do — no OFM was put back ===")
            results.append(("Color stops", "ok (nothing to do)"))
        else:
            cm_file = os.path.join(tmpdir, "colormap_names.json")
            Path(cm_file).write_text(json.dumps(ofm_icons), encoding="utf-8")
            results.append(("Color stops", run_step(
                "Color stops from OFM", build_colormap(cfg, cm_file), child_env)))

    print(f"\n{BAR}\n  SUMMARY — UNDO {'APPLIED' if args.apply else 'DRY RUN'}\n{BAR}")
    for name, status in results:
        print(f"  {name:12s} {status}")
    if not args.apply:
        print("\nThis was a preview. Re-run with --apply to put the files back.")
    elif isinstance(report, dict) and report.get("undo_backup"):
        print(f"\nWhat this undo overwrote is saved in:\n  {report['undo_backup']}")
        print('To reverse the undo:  python scripts\\add_icons\\add_icons.py --undo-from "'
              + Path(report["undo_backup"]).name + '" --apply')

    failed = [name for name, status in results if str(status).startswith("FAILED")]
    if failed:
        print("\n" + "!" * 64)
        print(f"  UNDO FAILED — step(s) did not complete: {', '.join(failed)}")
        print("  Scroll up to that step's output for the exact file + reason.")
        if not_back:
            print(f"\n  {len(not_back)} file(s) were NOT put back in Drive:")
            for n, w in not_back[:40]:
                print(f"    !! {n}" + (f"  ({w})" if w else ""))
            if len(not_back) > 40:
                print(f"    ... and {len(not_back) - 40} more")
        print("  Run the undo again: files already put back are skipped.")
        print("!" * 64)
        sys.exit(1)


# ── runner ──────────────────────────────────────────────────────────────────

def run_step(name: str, argv: list[str], child_env: dict) -> str:
    print(f"\n{BAR}\n  STEP: {name}\n{BAR}")
    print("  $ " + _fmt(argv) + "\n")
    # Feed 'yes' so the sub-script's own confirm prompt auto-accepts — we already
    # confirmed once at the top. Harmless for steps that never read stdin.
    proc = subprocess.run(argv, input="yes\n", text=True, env=child_env)
    if proc.returncode == 0:
        return "ok"
    print(f"\n  !! {name} exited with code {proc.returncode}. Continuing to the next step.")
    return f"FAILED (exit {proc.returncode})"


def main() -> None:
    p = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--apply", action="store_true",
                   help="actually make changes (default: preview all three)")
    p.add_argument("--sheet-id")
    p.add_argument("--creds")
    p.add_argument("--tab")
    p.add_argument("--ofm-folder")
    p.add_argument("--dst-folder")
    p.add_argument("--png-folder")
    p.add_argument("--csv")
    p.add_argument("--overwrite", action="store_true",
                   help="tags: replace existing Tags cells (default: keep them)")
    p.add_argument("--padding", type=int, help="crop: px of margin kept (default 5)")
    p.add_argument("--limit", type=int, help="crop: process at most N icons (testing)")
    p.add_argument("--no-backup", action="store_true",
                   help="crop: skip local backups (not recommended)")
    p.add_argument("--backup-root", help="crop: local folder for original backups")
    p.add_argument("--crop-all", action="store_true",
                   help="crop the whole catalog, not just the newly-linked icons")
    p.add_argument("--launchpad-dir", help="local ICON LAUNCHPAD folder to upload from")
    p.add_argument("--portal", action="store_true",
                   help="edit flow: force-push everything in PORTAL through the pipeline, "
                        "then file the files back into the launchpad")
    p.add_argument("--skip-upload", action="store_true",
                   help="don't upload local files to Drive first")
    p.add_argument("--skip-backfill", action="store_true")
    p.add_argument("--skip-ensure-rows", action="store_true",
                   help="portal: don't create MASTER rows for brand-new icons")
    p.add_argument("--new-status", default="DRAFT",
                   help="STATUS dropdown value for auto-created rows (default: DRAFT)")
    p.add_argument("--new-colorvar", default="NO",
                   help="Col. Var. dropdown value for auto-created rows (default: NO)")
    p.add_argument("--skip-color-stops", action="store_true",
                   help="don't read Color Stops / Thread Colors out of the pushed OFMs")
    p.add_argument("--skip-crop", action="store_true")
    p.add_argument("--skip-autotag", action="store_true",
                   help="don't auto-generate tags for icons missing from tags.csv")
    p.add_argument("--skip-tags", action="store_true")
    p.add_argument("--print-commands", action="store_true",
                   help="show the sub-commands that would run, then exit")
    p.add_argument("--backup-dir",
                   help="folder for the dated backups of overwritten Drive files "
                        "(default: ICON BACKUPS beside the launchpad, or BACKUP_DIR in .env.local)")
    p.add_argument("--undo", action="store_true",
                   help="put back the files the last push overwrote (preview; add --apply to do it)")
    p.add_argument("--undo-from", metavar="BACKUP_FOLDER",
                   help="like --undo, for the named backup folder instead of the last push")
    args = p.parse_args()

    env_local = load_env_local(ENV_LOCAL)
    cfg = {
        "python": sys.executable or "python",
        "apply": args.apply,
        "sheet_id": resolve("GOOGLE_SHEET_ID", args.sheet_id, env_local),
        "tab": args.tab or os.environ.get("GOOGLE_SHEET_TAB") or env_local.get("GOOGLE_SHEET_TAB") or "MASTER",
        "creds": args.creds or str(DEFAULT_CREDS),
        "ofm": resolve("OFM_FOLDER_ID", args.ofm_folder, env_local),
        "dst": resolve("DST_FOLDER_ID", args.dst_folder, env_local),
        "png": resolve("PNG_FOLDER_ID", args.png_folder, env_local),
        "csv": args.csv or str(DEFAULT_CSV),
        "launchpad": resolve("LAUNCHPAD_DIR", args.launchpad_dir, env_local, DEFAULT_LAUNCHPAD),
        "portal_dir": resolve("PORTAL_DIR", None, env_local, None),
        "local_png_ofm": resolve("LOCAL_PNG_OFM_DIR", None, env_local, None),
        "local_dst": resolve("LOCAL_DST_DIR", None, env_local, None),
        "backup_dir": resolve("BACKUP_DIR", args.backup_dir, env_local, None),
        "overwrite": args.overwrite, "padding": args.padding, "limit": args.limit,
        "no_backup": args.no_backup, "backup_root": args.backup_root,
        "new_status": args.new_status, "new_colorvar": args.new_colorvar,
        # Where the whole-catalog Color Stops CSV lands after every push.
        "stops_csv": resolve("COLOR_STOPS_CSV", None, env_local,
                             str(PROJECT_ROOT / "scripts" / "ofm_colormap" / "output" / "color_stops.csv")),
    }
    if not cfg["sheet_id"]:
        sys.exit("ERROR: no sheet id. Set GOOGLE_SHEET_ID in .env.local or pass --sheet-id.")

    has_folders = bool(cfg["ofm"] or cfg["dst"] or cfg["png"])

    # PORTAL edit flow: derive the outbox + filing folders from the launchpad
    # (all live inside it) unless overridden in .env.local.
    lp = Path(cfg["launchpad"])
    portal_dir = Path(cfg["portal_dir"]) if cfg["portal_dir"] else lp / PORTAL_SUBDIR
    local_png_ofm = Path(cfg["local_png_ofm"]) if cfg["local_png_ofm"] else lp / LOCAL_PNG_OFM_SUBDIR
    local_dst = Path(cfg["local_dst"]) if cfg["local_dst"] else lp / LOCAL_DST_SUBDIR
    shared_manifest = str(lp / ".upload_manifest.json")  # PORTAL shares the launchpad's manifest
    # Backups of overwritten Drive files live beside the launchpad, never inside
    # it: everything inside the launchpad is scanned for upload.
    backup_dir = Path(cfg["backup_dir"]) if cfg["backup_dir"] else lp.parent / BACKUP_SUBDIR
    cfg["backup_dir"] = str(backup_dir)

    if args.undo or args.undo_from:
        if args.portal:
            sys.exit("ERROR: --undo cannot be combined with --portal.")
        run_undo(args, cfg, local_png_ofm, local_dst, portal_dir, backup_dir, shared_manifest)
        return

    pf: list[Path] = []
    if args.portal:
        pf = portal_files(portal_dir)
        if not pf:
            sys.exit(f"PORTAL is empty ({portal_dir}) — drop the edited icon's files in first.")
        print(f"PORTAL edit flow: {len(pf)} file(s) in {portal_dir}")

    # Decide whether each step runs, with a reason when it doesn't.
    do_upload, why_upload = True, ""
    if args.skip_upload:
        do_upload, why_upload = False, "--skip-upload"
    elif not UPLOAD.exists():
        do_upload, why_upload = False, f"script missing: {UPLOAD}"
    elif not has_folders:
        do_upload, why_upload = False, "no OFM/DST/PNG folder IDs (set them in .env.local)"

    do_backfill, why_bf = True, ""
    if args.skip_backfill:
        do_backfill, why_bf = False, "--skip-backfill"
    elif not BACKFILL.exists():
        do_backfill, why_bf = False, f"script missing: {BACKFILL}"
    elif not has_folders:
        do_backfill, why_bf = False, "no OFM/DST/PNG folder IDs (set them in .env.local or pass --ofm-folder ...)"

    # Ensure-rows runs in the PORTAL flow only: it creates a MASTER row for any
    # brand-new icon in the batch so you don't have to add the row by hand first.
    do_ensure, why_ensure = True, ""
    if not args.portal:
        do_ensure, why_ensure = False, "portal flow only"
    elif args.skip_ensure_rows:
        do_ensure, why_ensure = False, "--skip-ensure-rows"
    elif not ENSURE.exists():
        do_ensure, why_ensure = False, f"script missing: {ENSURE}"

    do_colormap, why_colormap = True, ""
    if args.skip_color_stops:
        do_colormap, why_colormap = False, "--skip-color-stops"
    elif not COLORMAP.exists():
        do_colormap, why_colormap = False, f"script missing: {COLORMAP}"

    do_crop, why_crop = True, ""
    if args.skip_crop:
        do_crop, why_crop = False, "--skip-crop"
    elif not CROP.exists():
        do_crop, why_crop = False, f"script missing: {CROP}"

    do_autotag, why_autotag = True, ""
    if args.skip_autotag:
        do_autotag, why_autotag = False, "--skip-autotag"
    elif not AUTOTAG.exists():
        do_autotag, why_autotag = False, f"script missing: {AUTOTAG}"

    do_tags, why_tags = True, ""
    if args.skip_tags:
        do_tags, why_tags = False, "--skip-tags"
    elif not TAGS.exists():
        do_tags, why_tags = False, f"script missing: {TAGS}"
    elif not do_autotag and not Path(cfg["csv"]).exists():
        do_tags, why_tags = False, f"tags.csv missing: {cfg['csv']}"

    crop_scope = "whole catalog" if args.crop_all else "newly-linked PNGs only"

    # Banner
    mode = "PORTAL EDIT — " if args.portal else ""
    print(f"\n{BAR}\n  {mode}ADD ICONS — {'APPLY (writes changes)' if args.apply else 'DRY RUN (preview only)'}\n{BAR}")
    print(f"  Sheet tab   : {cfg['tab']}")
    print(f"  Credentials : {cfg['creds']}")
    print(f"  Folders     : OFM={'set' if cfg['ofm'] else '—'}  "
          f"DST={'set' if cfg['dst'] else '—'}  PNG={'set' if cfg['png'] else '—'}")
    ensure_seg = (f"[{'✓' if do_ensure else '·'}] ensure-rows   " if args.portal else "")
    print(f"  Plan        : "
          f"[{'✓' if do_upload else '·'}] upload   "
          f"{ensure_seg}"
          f"[{'✓' if do_backfill else '·'}] backfill   "
          f"[{'✓' if do_colormap else '·'}] color-stops   "
          f"[{'✓' if do_crop else '·'}] auto-crop ({crop_scope})   "
          f"[{'✓' if do_autotag else '·'}] auto-tag   "
          f"[{'✓' if do_tags else '·'}] tags")
    skip_checks = [("upload", do_upload, why_upload),
                   ("backfill", do_backfill, why_bf),
                   ("color-stops", do_colormap, why_colormap),
                   ("auto-crop", do_crop, why_crop),
                   ("auto-tag", do_autotag, why_autotag),
                   ("tags", do_tags, why_tags)]
    if args.portal:
        skip_checks.insert(1, ("ensure-rows", do_ensure, why_ensure))
    for label, ok, why in skip_checks:
        if not ok:
            print(f"     - {label} will be skipped: {why}")

    # --print-commands: show what would run and stop.
    if args.print_commands:
        show_report = do_backfill and do_crop and not args.crop_all and args.apply
        print(f"\n{BAR}\n  COMMANDS\n{BAR}")
        if do_upload:
            if args.portal:
                print("  1) " + _fmt(build_upload(cfg, "<uploaded.json>" if args.apply else None,
                                                  launchpad=str(portal_dir), force=True,
                                                  manifest=shared_manifest)))
            else:
                print("  1) " + _fmt(build_upload(cfg, "<uploaded.json>" if args.apply else None)))
        if do_ensure:
            print("  1.5) " + _fmt(build_ensure_rows(cfg, "<portal_icon_files.json>"))
                  + "   (names derived from the PORTAL files)")
        if do_backfill:
            print("  2) " + _fmt(build_backfill(cfg, "<report.json>" if show_report else None)))
        if do_colormap:
            if args.portal:
                print("  2.5) " + _fmt(build_colormap(cfg, "<colormap_names.json>"))
                      + "   (OFM icons in this push; recomputes on edits)")
            elif args.apply:
                print("  2.5) " + _fmt(build_colormap(cfg, "<colormap_names.json>"))
                      + "   (OFM icons from the upload report)")
            else:
                print("  2.5) color-stops skipped in dry-run (needs the OFM links written); runs with --apply")
        if do_crop:
            if args.crop_all:
                print("  3) " + _fmt(build_crop(cfg, None)))
            elif not args.apply:
                print("  3) auto-crop skipped in dry-run (needs links); use --apply, or --crop-all to preview all")
            else:
                print("  3) " + _fmt(build_crop(cfg, "<newly-linked.json>")) + "   (names from upload + backfill reports)")
        if do_autotag:
            print("  4) " + _fmt(build_autotag(cfg)))
        if do_tags:
            print("  5) " + _fmt(build_tags(cfg)))
        if args.portal:
            print(f"  6) file PORTAL files -> {LOCAL_PNG_OFM_SUBDIR} (png/ofm) + {LOCAL_DST_SUBDIR} (dst); clear PORTAL")
        return

    if not (do_upload or do_backfill or do_colormap or do_crop or do_autotag or do_tags):
        sys.exit("Nothing to run.")

    # One confirmation for the whole run.
    if args.apply:
        print("\nAPPLY MODE — this uploads to Drive, and writes to the sheet + PNGs in Drive.")
        if input("Type 'yes' to run all steps for real: ").strip().lower() != "yes":
            sys.exit("Aborted — nothing changed.")

    child_env = os.environ.copy()
    child_env["GOOGLE_SHEET_ID"] = cfg["sheet_id"]
    child_env["GOOGLE_SHEET_TAB"] = cfg["tab"]

    results: list[tuple[str, str]] = []
    tmpdir = tempfile.mkdtemp(prefix="add_icons_")
    report_path = os.path.join(tmpdir, "backfill_report.json")
    upload_report_path = os.path.join(tmpdir, "upload_report.json")
    # Auto-crop's "new" set = newly-linked PNGs (backfill) + changed PNGs (upload).
    # Color stops (regular flow) also needs the upload report for its OFM set.
    want_report = do_crop and not args.crop_all and args.apply
    # Every real run asks the upload step for its report: it also lists the
    # files that did not reach Drive.
    want_upload_report = bool(args.apply)

    # 1) Upload local files to Drive
    upload_status = "skipped"
    if do_upload:
        if args.portal:
            upload_argv = build_upload(cfg, upload_report_path if want_upload_report else None,
                                       launchpad=str(portal_dir), force=True, manifest=shared_manifest)
        else:
            upload_argv = build_upload(cfg, upload_report_path if want_upload_report else None)
        upload_status = run_step("Upload to Drive", upload_argv, child_env)
        results.append(("Upload", upload_status))
    else:
        print(f"\n=== Upload: SKIPPED — {why_upload} ===")
        results.append(("Upload", "skipped"))

    # 1.5) Ensure a MASTER row exists for each NEW icon in the PORTAL batch, so
    #      you never have to add the row by hand before pushing. Runs before
    #      backfill so the new rows are present for the link-fill.
    if do_ensure:
        names_file = os.path.join(tmpdir, "portal_icon_files.json")
        Path(names_file).write_text(json.dumps([p.name for p in pf]), encoding="utf-8")
        results.append(("Ensure rows", run_step(
            "Ensure sheet rows for new icons", build_ensure_rows(cfg, names_file), child_env)))
    elif args.portal:
        print(f"\n=== Ensure rows: SKIPPED — {why_ensure} ===")
        results.append(("Ensure rows", "skipped"))

    # 2) Backfill
    if do_backfill:
        results.append(("Backfill", run_step(
            "Backfill", build_backfill(cfg, report_path if want_report else None), child_env)))
    else:
        print(f"\n=== Backfill: SKIPPED — {why_bf} ===")
        results.append(("Backfill", "skipped"))

    # 2.5) Color stops: read the as-sewn sequence out of the OFMs in this push
    #      and write Color Stops + Thread Colors for exactly those icons. New
    #      icons get stops in the same push; a re-sent OFM is recomputed, so an
    #      edit refreshes its sequence too. Runs after backfill because it
    #      resolves each OFM through its (just-written) MASTER link.
    if do_colormap:
        if not args.apply:
            print("\n=== Color stops: SKIPPED in dry-run ===")
            print("   New OFM links aren't on the sheet until we actually write, so there's")
            print("   nothing to scope to yet. Runs automatically with --apply.")
            results.append(("Color stops", "skipped (dry-run)"))
        else:
            if args.portal:
                # Deterministic for the portal flow: exactly the OFMs you sent.
                cm_names = sorted({_icon_name(p.name) for p in pf if p.suffix.lower() == ".ofm"})
            else:
                cm_names = read_ofm_icons(upload_report_path)
            if not cm_names:
                print("\n=== Color stops: nothing to do — this push had no OFM ===")
                results.append(("Color stops", "ok (nothing new)"))
            else:
                cm_file = os.path.join(tmpdir, "colormap_names.json")
                Path(cm_file).write_text(json.dumps(cm_names), encoding="utf-8")
                print(f"\n  Color stops will process {len(cm_names)} icon(s): "
                      + ", ".join(cm_names[:8]) + (" ..." if len(cm_names) > 8 else ""))
                results.append(("Color stops", run_step(
                    "Color stops from OFM", build_colormap(cfg, cm_file), child_env)))
    else:
        print(f"\n=== Color stops: SKIPPED — {why_colormap} ===")
        results.append(("Color stops", "skipped"))

    # 3) Auto-crop
    if do_crop:
        if args.crop_all:
            results.append(("Auto-crop", run_step("Auto-crop (all)", build_crop(cfg, None), child_env)))
        elif not args.apply:
            print("\n=== Auto-crop: SKIPPED in dry-run ===")
            print("   New PNGs aren't linked/uploaded until we actually write, so there's nothing")
            print("   to preview here. Run with --apply, or use --crop-all to preview the whole catalog.")
            results.append(("Auto-crop", "skipped (dry-run)"))
        else:
            new_names = set(read_png_icons(report_path)) | set(read_png_icons(upload_report_path))
            if args.portal:
                # Deterministic for the portal flow: always crop the PNGs you actually
                # sent, instead of inferring them from the upload/backfill reports (which
                # can leave the set empty and silently skip the crop). Crop still skips any
                # PNG that's already tight, so this never over-crops.
                new_names |= {p.stem for p in pf if p.suffix.lower() == ".png"}
            new_names = sorted(new_names)
            if not new_names:
                if args.portal:
                    print("\n=== Auto-crop: nothing to do — this push had no catalog PNG to crop ===")
                    print("   (Auto-crop only trims .png files. The OFM/DST were sent, but no PNG was.)")
                else:
                    print("\n=== Auto-crop: nothing to do — no new or changed PNGs this run ===")
                    print("   (Use --crop-all to re-crop the whole catalog.)")
                results.append(("Auto-crop", "ok (nothing new)"))
            else:
                only_file = os.path.join(tmpdir, "new_pngs.json")
                Path(only_file).write_text(json.dumps(new_names), encoding="utf-8")
                print(f"\n  Auto-crop will process {len(new_names)} new/changed icon(s).")
                results.append(("Auto-crop", run_step(
                    "Auto-crop (new icons)", build_crop(cfg, only_file), child_env)))
    else:
        print(f"\n=== Auto-crop: SKIPPED — {why_crop} ===")
        results.append(("Auto-crop", "skipped"))

    # 4) Auto-tag: append any icons missing from tags.csv (before the sheet write).
    if do_autotag:
        results.append(("Auto-tag", run_step("Auto-tag new icons", build_autotag(cfg), child_env)))
    else:
        print(f"\n=== Auto-tag: SKIPPED — {why_autotag} ===")
        results.append(("Auto-tag", "skipped"))

    # 5) Tags
    if do_tags:
        results.append(("Tags", run_step("Tags", build_tags(cfg), child_env)))
    else:
        print(f"\n=== Tags: SKIPPED — {why_tags} ===")
        results.append(("Tags", "skipped"))

    # PORTAL: file the sent files back into the launchpad (only after a real,
    # successful upload — so nothing is moved if the push failed). Files the
    # upload step could not get into Drive are never filed: they stay in PORTAL
    # so the next send picks them up.
    not_sent = read_failed_uploads(upload_report_path) if (do_upload and args.apply) else []
    not_filed = 0  # sent to Drive, but could not be written into the launchpad
    if args.portal and args.apply:
        if upload_status == "ok":
            print(f"\n{BAR}\n  FILING PORTAL FILES BACK INTO THE LAUNCHPAD\n{BAR}")
            not_filed = file_away(portal_files(portal_dir), local_png_ofm, local_dst,
                                  skip_dirs=(portal_dir, backup_dir))
            results.append(("File away", "ok" if not not_filed
                            else f"FAILED ({not_filed} not filed, still in PORTAL)"))
        elif not_sent:
            keep = {n.lower() for n, _why in not_sent}
            sent = [pp for pp in portal_files(portal_dir) if pp.name.lower() not in keep]
            print(f"\n{BAR}\n  FILING THE UPLOADED FILES BACK INTO THE LAUNCHPAD\n{BAR}")
            not_filed = file_away(sent, local_png_ofm, local_dst, left_in_portal=len(keep),
                                  skip_dirs=(portal_dir, backup_dir))
            results.append(("File away", f"ok ({len(keep)} left in PORTAL)" if not not_filed
                            else f"FAILED ({not_filed} not filed, {len(keep)} not sent; all still in PORTAL)"))
        else:
            print("\n=== File away: SKIPPED — upload didn't succeed, leaving PORTAL as-is ===")
            results.append(("File away", "skipped"))

    # Summary
    print(f"\n{BAR}\n  SUMMARY — {'APPLIED' if args.apply else 'DRY RUN'}\n{BAR}")
    for name, status in results:
        print(f"  {name:12s} {status}")
    if not args.apply:
        print("\nThis was a preview. Re-run with --apply to make the changes.")

    up_report = read_json(upload_report_path) if (do_upload and args.apply) else None
    if isinstance(up_report, dict) and up_report.get("backup") and up_report.get("backup_files"):
        print(f"\nThe Drive files this push overwrote ({up_report['backup_files']}) are saved in:\n  {up_report['backup']}")
        print('To put them back: run "Icon Edit - PORTAL UNDO"  (python scripts\\add_icons\\add_icons.py --undo --apply).')

    failed = [name for name, status in results if str(status).startswith("FAILED")]
    if failed:
        print("\n" + "!" * 64)
        print(f"  RUN FAILED — step(s) did not complete: {', '.join(failed)}")
        print("  Scroll up to that step's output for the exact icon + reason.")
        if not_sent:
            print(f"\n  {len(not_sent)} file(s) did NOT reach Drive:")
            for n, why in not_sent[:40]:
                print(f"    !! {n}" + (f"  ({why})" if why else ""))
            if len(not_sent) > 40:
                print(f"    ... and {len(not_sent) - 40} more")
            if args.portal:
                print("  They are still in PORTAL. Run the send again to send just these.")
            else:
                print("  Run it again: they are still marked as not uploaded.")
        if not_filed:
            print(f"\n  {not_filed} file(s) reached Drive but could not be written into the launchpad.")
            print("  They are still in PORTAL. Run the send again: nothing is re-sent, they are only filed.")
        print("!" * 64)
        sys.exit(1)


if __name__ == "__main__":
    main()
