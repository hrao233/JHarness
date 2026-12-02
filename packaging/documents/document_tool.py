"""Offline document operations shipped with JHarness. See --help and create --help."""
import argparse
import importlib.metadata
import json
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent

def inspect_file(file):
    suffix = file.suffix.lower()
    if suffix == ".pdf":
        from pypdf import PdfReader
        reader = PdfReader(file)
        return {"pages": [{"page": i + 1, "text": page.extract_text()} for i, page in enumerate(reader.pages)]}
    if suffix == ".docx":
        from docx import Document
        document = Document(file)
        return {"paragraphs": [p.text for p in document.paragraphs],
                "tables": [[[c.text for c in row.cells] for row in table.rows] for table in document.tables]}
    if suffix == ".pptx":
        from pptx import Presentation
        return {"slides": [{"slide": i + 1, "text": [shape.text for shape in slide.shapes if shape.has_text_frame],
                            "tables": [[[cell.text for cell in row.cells] for row in shape.table.rows]
                                       for shape in slide.shapes if shape.has_table]}
                           for i, slide in enumerate(Presentation(file).slides)]}
    if suffix == ".xlsx":
        from openpyxl import load_workbook
        workbook = load_workbook(file, read_only=True, data_only=False)
        try:
            return {"sheets": {sheet.title: list(sheet.values) for sheet in workbook}}
        finally:
            workbook.close()
    raise ValueError("Use PDF, DOCX, PPTX or XLSX. Convert legacy DOC/PPT files with LibreOffice first.")

def create_file(file, spec):
    file.parent.mkdir(parents=True, exist_ok=True)
    if file.exists():
        raise FileExistsError("Choose a new output path; create does not overwrite existing files: " + str(file))
    suffix = file.suffix.lower()
    title = spec.get("title", "")
    paragraphs = spec.get("paragraphs", [])
    if suffix == ".docx":
        from docx import Document
        from docx.shared import Pt
        document = Document()
        document.styles["Normal"].font.size = Pt(11)
        if title:
            document.add_heading(title, 0)
        for text in paragraphs:
            document.add_paragraph(text)
        document.save(file)
    elif suffix == ".pptx":
        from pptx import Presentation
        from pptx.util import Inches, Pt
        from pptx.dml.color import RGBColor
        deck = Presentation()
        deck.slide_width, deck.slide_height = Inches(13.333), Inches(7.5)
        for item in spec.get("slides", [{"title": title, "body": paragraphs}]):
            slide = deck.slides.add_slide(deck.slide_layouts[6])
            heading = slide.shapes.add_textbox(Inches(.7), Inches(.5), Inches(12), Inches(1)).text_frame
            heading.text = item.get("title", "")
            heading.paragraphs[0].font.size = Pt(30)
            heading.paragraphs[0].font.color.rgb = RGBColor.from_string("17324D")
            body = slide.shapes.add_textbox(Inches(.8), Inches(1.8), Inches(11.8), Inches(5)).text_frame
            body.word_wrap = True
            for index, text in enumerate(item.get("body", [])):
                paragraph = body.paragraphs[0] if index == 0 else body.add_paragraph()
                paragraph.text = text
                paragraph.font.size = Pt(22)
                paragraph.space_after = Pt(18)
        deck.save(file)
    elif suffix == ".pdf":
        from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer
        from reportlab.lib.styles import getSampleStyleSheet
        from reportlab.pdfbase import pdfmetrics
        from reportlab.pdfbase.cidfonts import UnicodeCIDFont
        from xml.sax.saxutils import escape
        pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
        styles = getSampleStyleSheet()
        for name in ("Title", "BodyText"):
            styles[name].fontName = "STSong-Light"
            styles[name].wordWrap = "CJK"
        flow = []
        if title:
            flow.extend([Paragraph(escape(title), styles["Title"]), Spacer(1, 18)])
        for text in paragraphs:
            flow.extend([Paragraph(escape(text), styles["BodyText"]), Spacer(1, 10)])
        if not flow:
            raise ValueError("PDF content must not be empty")
        SimpleDocTemplate(str(file)).build(flow)
    elif suffix == ".xlsx":
        from openpyxl import Workbook
        workbook = Workbook()
        workbook.remove(workbook.active)
        for name, rows in spec.get("sheets", {"Sheet1": []}).items():
            sheet = workbook.create_sheet(name)
            for row in rows:
                sheet.append(row)
        workbook.save(file)
    else:
        raise ValueError("Output extension must be .pdf, .docx, .pptx or .xlsx")

def convert(file, output, target="pdf"):
    office = ROOT / "libreoffice" / "program" / "soffice.com"
    if not office.is_file():
        raise FileNotFoundError("Bundled LibreOffice is missing: " + str(office))
    output.mkdir(parents=True, exist_ok=True)
    expected = output / (file.stem + "." + target)
    if expected.exists():
        raise FileExistsError("Choose an empty conversion directory: " + str(expected))
    with tempfile.TemporaryDirectory(prefix="jharness-office-") as profile:
        profile_path = Path(profile)
        (profile_path / "user").mkdir()
        (profile_path / "user" / "registrymodifications.xcu").write_text(
            '<?xml version="1.0"?><oor:items xmlns:oor="http://openoffice.org/2001/registry">'
            '<item oor:path="/org.openoffice.Office.Common/Security/Scripting">'
            '<prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item></oor:items>', encoding="utf-8")
        process = subprocess.Popen([str(office), "-env:UserInstallation=" + profile_path.as_uri(),
                                    "--headless", "--nologo", "--nodefault", "--norestore", "--convert-to", target,
                                    "--outdir", str(output), str(file)],
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                   creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        try:
            stdout, _ = process.communicate(timeout=120)
        except subprocess.TimeoutExpired:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], capture_output=True)
            else:
                process.kill()
            process.communicate()
            raise TimeoutError("LibreOffice conversion exceeded 120 seconds")
        if process.returncode or not expected.is_file() or not expected.stat().st_size:
            raise RuntimeError("Conversion failed: " + stdout.decode("utf-8", errors="replace"))
    return expected

def render(file, output, scale):
    import pypdfium2 as pdfium
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="jharness-render-") as temp:
        pdf = file if file.suffix.lower() == ".pdf" else convert(file, Path(temp))
        document = pdfium.PdfDocument(pdf)
        images = []
        try:
            for index in range(len(document)):
                target = output / f"page-{index + 1:03}.png"
                if target.exists():
                    raise FileExistsError("Choose an empty rendering directory: " + str(target))
                page = document[index]
                bitmap = page.render(scale=scale)
                bitmap.to_pil().save(target)
                bitmap.close()
                page.close()
                images.append(str(target))
        finally:
            document.close()
        return images

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("doctor", help="Check bundled libraries and renderer paths")
    inspect = commands.add_parser("inspect", help="Extract structured text; does not check visual layout")
    inspect.add_argument("file", type=Path)
    create = commands.add_parser("create", help='Create from UTF-8 JSON: {"title":"...","paragraphs":["..."]}; PPTX: {"slides":[{"title":"...","body":["..."]}]}; XLSX: {"sheets":{"Sheet1":[["A","B"],[1,2]]}}')
    create.add_argument("file", type=Path)
    create.add_argument("--spec", required=True, type=Path)
    rendering = commands.add_parser("render", help="Render PDF/Word/PPT/Excel to numbered PNG images")
    rendering.add_argument("file", type=Path)
    rendering.add_argument("--output", required=True, type=Path)
    rendering.add_argument("--scale", type=float, default=1.5)
    conversion = commands.add_parser("convert", help="Convert Office files with the bundled LibreOffice")
    conversion.add_argument("file", type=Path)
    conversion.add_argument("--output", required=True, type=Path)
    conversion.add_argument("--format", choices=["pdf", "docx", "pptx", "xlsx"], default="pdf")
    args = parser.parse_args()
    if args.command == "doctor":
        packages = {name: importlib.metadata.version(name) for name in
                    ["python-docx", "python-pptx", "pypdf", "pypdfium2", "reportlab", "openpyxl", "PyYAML"]}
        office = ROOT / "libreoffice" / "program" / "soffice.com"
        if not office.is_file():
            raise FileNotFoundError(office)
        result = {"packages": packages, "libreoffice": str(office), "offline": True}
    elif args.command == "inspect":
        result = inspect_file(args.file.resolve())
    elif args.command == "create":
        create_file(args.file.resolve(), json.loads(args.spec.read_text(encoding="utf-8-sig")))
        result = {"created": str(args.file.resolve())}
    elif args.command == "render":
        if not 0.1 <= args.scale <= 4:
            parser.error("scale must be between 0.1 and 4")
        result = {"images": render(args.file.resolve(), args.output.resolve(), args.scale)}
    else:
        result = {"converted": str(convert(args.file.resolve(), args.output.resolve(), args.format))}
    print(json.dumps(result, ensure_ascii=False, default=str))

if __name__ == "__main__":
    main()
