"""Offline screenshot OCR. One CPU model pair and one result per worker."""
import hashlib
import io
import json
import os
from pathlib import Path
import sys


def offline(event, args):
    # RapidOCR can try downloading a dictionary if an ONNX file lacks one.
    # A broken installation must fail locally so the host can use Tesseract.
    if event in ("socket.connect", "socket.getaddrinfo"):
        raise OSError("Offline OCR worker")


sys.addaudithook(offline)
root = Path(sys.argv[1])
sys.path.insert(0, str(root / "packages"))
os.environ["OPENBLAS_NUM_THREADS"] = "1"
os.environ["OMP_NUM_THREADS"] = "1"

import cv2
from PIL import Image
from rapidocr import ModelType, RapidOCR


cv2.setNumThreads(1)
engine = RapidOCR(params={
    "Global.log_level": "error",
    "Global.use_cls": False,
    # The service counts weak matches too when deciding whether text is unique.
    "Global.text_score": 0.0,
    "Det.model_type": ModelType.TINY,
    "Det.model_path": str(root / "models" / "PP-OCRv6_det_tiny.onnx"),
    "Det.limit_type": "max",
    "Det.limit_side_len": 960,
    "Rec.model_type": ModelType.SMALL,
    "Rec.model_path": str(root / "models" / "PP-OCRv6_rec_small.onnx"),
    "EngineConfig.onnxruntime.intra_op_num_threads": min(4, os.cpu_count() or 1),
    "EngineConfig.onnxruntime.inter_op_num_threads": 1,
    "EngineConfig.onnxruntime.enable_cpu_mem_arena": True,
})


def recognize(png, width, height, single_line):
    with Image.open(io.BytesIO(png), formats=["PNG"]) as image:
        if image.size != (width, height) or image.getexif().get(274, 1) != 1:
            raise ValueError("Unexpected screenshot geometry")
        # RapidOCR persists use_det across calls. Always reset it for the next frame.
        result = engine(image, use_det=True)
        if result.txts:
            return [
                [text.strip(), float(score), float(box[:, 0].mean()) / width,
                 float(box[:, 1].mean()) / height]
                for box, text, score in zip(result.boxes, result.txts, result.scores, strict=True)
            ]
        # Only a verified single-line crop may use its centre without a box.
        if single_line:
            line = engine(image, use_det=False)
            if line.txts and len(line.txts) == 1 and line.txts[0].strip() and line.scores[0] >= 0.85:
                return [[line.txts[0].strip(), float(line.scores[0]), 0.5, 0.5]]
        return []


def read_frame(header, last):
    size, width, height, single_line = map(int, header.split())
    if not (0 < size <= 64 * 1024 * 1024 and width > 0 and height > 0 and single_line in (0, 1)):
        raise ValueError("Invalid OCR frame")
    png = sys.stdin.buffer.read(size)
    if len(png) != size:
        raise EOFError("Incomplete OCR frame")
    key = (hashlib.sha256(png).digest(), width, height, single_line)
    if last and last[0] == key:
        return last
    rows = recognize(png, width, height, single_line)
    return key, json.dumps(rows, allow_nan=False, ensure_ascii=False).encode("utf-8") + b"\n"


# Only the digest and serialized result survive while waiting for another frame.
previous = None
while header := sys.stdin.buffer.readline(96):
    previous = read_frame(header, previous)
    sys.stdout.buffer.write(previous[1])
    sys.stdout.buffer.flush()
