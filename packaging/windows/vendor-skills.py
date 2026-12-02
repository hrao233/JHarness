"""Refresh upstream reference snapshots at fixed commits. Adapted SKILL.md files are preserved."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / ".cache" / "skills"
SOURCES = [
    ("anthropics/skills", "6e83444ffacecd38b93d1be8381967de84a427f6", {
        "skills/frontend-design": ("core", "frontend-design"),
        "skills/webapp-testing": ("core", "webapp-testing"),
        "skills/pdf": ("documents", "pdf"), "skills/docx": ("documents", "docx"),
        "skills/pptx": ("documents", "pptx"), "skills/xlsx": ("documents", "xlsx")}),
    ("openai/skills", "49f948faa9258a0c61caceaf225e179651397431", {
        "skills/.system/skill-creator": ("core", "skill-creator")}),
    ("obra/superpowers", "22f0b463e7a5e579904dd6211a520321035526f7", {
        "skills/systematic-debugging": ("core", "systematic-debugging")}),
]

def main():
    CACHE.mkdir(parents=True, exist_ok=True)
    records = []
    for repository, commit, skills in SOURCES:
        archive_file = CACHE / (repository.replace("/", "-") + "-" + commit + ".zip")
        if not archive_file.exists():
            partial = archive_file.with_suffix(".partial")
            subprocess.run(["curl.exe", "--fail", "-L", "--retry", "3", "--max-time", "300", "--silent", "--show-error",
                            f"https://codeload.github.com/{repository}/zip/{commit}", "-o", str(partial)], check=True)
            partial.replace(archive_file)
        with zipfile.ZipFile(archive_file) as archive:
            prefix = archive.namelist()[0].split("/")[0] + "/"
            notices = [name for name in ["LICENSE", "LICENSE.txt", "THIRD_PARTY_NOTICES.md"]
                       if prefix + name in archive.namelist()]
            for source, (plugin, name) in skills.items():
                dest = ROOT / "bundled" / "plugins" / plugin / "1.0.0" / "skills" / name
                dest.mkdir(parents=True, exist_ok=True)
                hashes = {}
                for member in archive.namelist():
                    if not member.startswith(prefix + source + "/") or member.endswith("/"):
                        continue
                    relative = Path(member[len(prefix + source + "/"):])
                    if ".." in relative.parts or relative.is_absolute():
                        raise ValueError("Invalid archive path")
                    body = archive.read(member)
                    target = dest / "upstream" / relative
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(body)
                    hashes[relative.as_posix()] = hashlib.sha256(body).hexdigest()
                for notice in notices:
                    (dest / ("UPSTREAM-" + notice)).write_bytes(archive.read(prefix + notice))
                records.append({"skill": name, "repository": repository, "commit": commit, "path": source, "sha256": hashes})
    (ROOT / "bundled" / "sources.lock.json").write_text(json.dumps(records, indent=2) + "\n", encoding="utf-8")
    print("VENDORED_SKILLS", len(records))

if __name__ == "__main__":
    main()
