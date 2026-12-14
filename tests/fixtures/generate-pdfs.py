"""Rebuild the two synthetic PDF fixtures without downloading any source files."""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont
from reportlab.lib.pagesizes import letter
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas


FIXTURES = Path(__file__).resolve().parent


def scanned_pdf():
    scan = Image.new("L", (1224, 1584), 250)
    draw = ImageDraw.Draw(scan)
    heading = ImageFont.load_default(size=48)
    body = ImageFont.load_default(size=28)

    draw.text((112, 142), "Scanned reference sheet", font=heading, fill=28)
    draw.line((112, 222, 1112, 222), fill=105, width=3)
    draw.multiline_text(
        (112, 274),
        "This sample page contains a single raster image.\n"
        "The visible heading and labels have no selectable text.\n"
        "Use it to check scanned-document handling.",
        font=body,
        fill=48,
        spacing=24,
    )
    for label, y in (("Image quality", 540), ("Page alignment", 640), ("Legibility", 740)):
        draw.rectangle((112, y, 146, y + 34), outline=70, width=3)
        draw.text((170, y), label, font=body, fill=48)

    width, height = letter
    document = canvas.Canvas(str(FIXTURES / "scanned.pdf"), pagesize=letter, invariant=1)
    document.setTitle("Scanned reference sheet")
    document.drawImage(ImageReader(scan), 0, 0, width, height)
    document.showPage()
    document.save()


def long_pdf():
    document = canvas.Canvas(
        str(FIXTURES / "300-pages.pdf"),
        pagesize=letter,
        invariant=1,
        pageCompression=1,
    )
    document.setTitle("Reader pagination fixture")

    for page in range(1, 301):
        document.setFont("Helvetica-Bold", 22)
        document.drawString(56, 724, f"Reader pagination fixture: page {page}")
        document.line(56, 700, 556, 700)

        for column, x in (("Left", 56), ("Right", 323)):
            text = document.beginText(x, 670)
            text.setFont("Helvetica", 10)
            text.setLeading(20)
            for entry in range(1, 25):
                text.textLine(f"{column} column, page {page:03d}, entry {entry:02d}.")
            document.drawText(text)

        document.line(56, 72, 556, 72)
        document.setFont("Helvetica", 10)
        document.drawRightString(556, 54, f"Page {page} of 300")
        document.showPage()

    document.save()


if __name__ == "__main__":
    scanned_pdf()
    long_pdf()
