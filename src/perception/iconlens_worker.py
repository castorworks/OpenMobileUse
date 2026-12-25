"""One local SDK instance per worker. Only exchange PNGs and compact JSON."""
import io
import json
import os
import sys

from PIL import Image
from iconlens import IconLens


model = IconLens(os.environ["OMU_ICONLENS_MODEL_DIR"], device="cpu")
while header := sys.stdin.buffer.readline():
    data = sys.stdin.buffer.read(int(header))
    with Image.open(io.BytesIO(data)) as image:
        result = model.predict(image)
    icons = [
        [icon["name"], icon["confidence"], icon["bbox"]]
        for icon in result["icons"] if icon.get("name")
    ]
    print(json.dumps([result["width"], result["height"], icons], allow_nan=False), flush=True)
