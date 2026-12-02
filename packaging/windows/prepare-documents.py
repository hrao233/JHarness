"""Build the redistributable document runtime; never runs on an end user's machine.

Run with a build Python containing pip. --refresh-lock explicitly resolves new wheels.
Normal builds download only the versions/hashes recorded in document-runtime.lock.json.
"""
import argparse
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / ".cache" / "documents"
DEST = ROOT / "document-runtime"
LOCK = Path(__file__).with_name("document-runtime.lock.json")
BASE = [
    {"name": "python.zip", "url": "https://www.python.org/ftp/python/3.14.10/python-3.14.10-embed-amd64.zip",
     "sha256": "90905e64a840557d8c1bc4f5b74db3d7ee85e3ffb217611cac1c7813acea4159"},
    {"name": "libreoffice.msi", "url": "https://download.documentfoundation.org/libreoffice/stable/26.8.3/win/x86_64/LibreOffice_26.8.3_Win_x86-64.msi",
     "sha256": "0e6918c273eabbdbbd800ee0dacbbf130a14c13c2e4cec861b06dd59e015bf94"},
]

def digest(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()

def download(item):
    file = CACHE / item["name"]
    if file.exists() and digest(file) == item["sha256"]:
        return file
    partial = file.with_suffix(file.suffix + ".partial")
    print("Downloading", item["name"], flush=True)
    subprocess.run(["curl.exe", "--fail", "--location", "--retry", "3", "--connect-timeout", "30",
                    "--max-time", "900", "--silent", "--show-error", item["url"], "-o", str(partial)], check=True)
    if digest(partial) != item["sha256"]:
        raise RuntimeError("SHA256 mismatch: " + item["name"])
    partial.replace(file)
    return file

def refresh():
    wheels = CACHE / "wheels"
    wheels.mkdir(exist_ok=True)
    subprocess.run([sys.executable, "-m", "pip", "download", "--dest", str(wheels),
                    "--only-binary=:all:", "--platform", "win_amd64", "--python-version", "3.14",
                    "python-docx", "python-pptx", "pypdf", "pypdfium2", "reportlab", "openpyxl", "PyYAML"], check=True)
    records = []
    for file in sorted(wheels.glob("*.whl")):
        name, version = file.name.split("-")[:2]
        with urllib.request.urlopen(f"https://pypi.org/pypi/{name}/{version}/json", timeout=30) as response:
            metadata = json.load(response)
        upstream = next(x for x in metadata["urls"] if x["filename"] == file.name)
        if digest(file) != upstream["digests"]["sha256"]:
            raise RuntimeError("PyPI digest mismatch: " + file.name)
        records.append({"name": file.name, "url": upstream["url"], "sha256": upstream["digests"]["sha256"]})
        shutil.copy2(file, CACHE / file.name)
    LOCK.write_text(json.dumps({"version": 1, "python": "3.14.10", "libreoffice": "26.8.3",
                               "files": BASE + records}, indent=2) + "\n", encoding="utf-8")

def trim_libreoffice(office):
    """Remove GUI-only help, clipart, spellcheck dictionaries, and unused UI locales."""
    for rel in ("libreoffice.msi", "help", "readmes", "share/gallery"):
        target = office / rel
        if target.is_dir():
            shutil.rmtree(target)
        elif target.is_file():
            target.unlink()
    extensions = office / "share" / "extensions"
    if extensions.is_dir():
        for entry in extensions.iterdir():
            if entry.is_dir() and entry.name.startswith("dict-"):
                shutil.rmtree(entry)
    resources = office / "program" / "resource"
    keep_locales = {"common", "en_US", "en_GB", "zh_CN", "zh_TW"}
    if resources.is_dir():
        for entry in resources.iterdir():
            if entry.is_dir() and entry.name not in keep_locales:
                shutil.rmtree(entry)
    config = office / "share" / "config"
    if config.is_dir():
        for entry in config.glob("images_*.zip"):
            if entry.name != "images_colibre.zip":
                entry.unlink()

def build():
    lock = json.loads(LOCK.read_text(encoding="utf-8"))
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(download, lock["files"]))
    python = DEST / "python"
    python.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(CACHE / "python.zip") as archive:
        archive.extractall(python)
    site = python / "Lib" / "site-packages"
    site.mkdir(parents=True, exist_ok=True)
    for item in lock["files"]:
        if item["name"].endswith(".whl"):
            with zipfile.ZipFile(CACHE / item["name"]) as archive:
                archive.extractall(site)
    (python / "python314._pth").write_text("python314.zip\n.\nLib/site-packages\nimport site\n", encoding="utf-8")
    office = DEST / "libreoffice"
    if not (office / "program" / "soffice.exe").is_file():
        extract = CACHE / "office-extracted"
        extract.mkdir(exist_ok=True)
        print("Extracting LibreOffice (administrative image, no system install)", flush=True)
        subprocess.run(["msiexec.exe", "/a", str(CACHE / "libreoffice.msi"), "/qn",
                        "TARGETDIR=" + str(extract), "/l*v", str(CACHE / "office-extract.log")], check=True, timeout=240)
        candidates = list(extract.rglob("program/soffice.exe"))
        if len(candidates) != 1:
            raise RuntimeError("Cannot locate extracted LibreOffice: " + str(candidates))
        shutil.copytree(candidates[0].parent.parent, office, dirs_exist_ok=True)
    trim_libreoffice(office)
    shutil.copy2(ROOT / "packaging" / "documents" / "document_tool.py", DEST / "document_tool.py")
    shutil.copy2(LOCK, DEST / "runtime-lock.json")
    subprocess.run([str(python / "python.exe"), str(DEST / "document_tool.py"), "doctor"], check=True)
    subprocess.run([str(python / "python.exe"), "-c",
                    "import docx,pptx,pypdf,pypdfium2,reportlab,openpyxl,yaml; print('DOCUMENT_RUNTIME_READY')"], check=True)

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--refresh-lock", action="store_true")
    args = parser.parse_args()
    CACHE.mkdir(parents=True, exist_ok=True)
    if args.refresh_lock:
        refresh()
    build()
