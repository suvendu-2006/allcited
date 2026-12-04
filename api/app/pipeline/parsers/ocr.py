"""
OCR provider interface supporting Tesseract and EasyOCR.
Configured via OCR_PROVIDER ('tesseract' or 'easyocr') and OCR_LANGS ('eng+hin').
"""

import importlib.util
import logging
import os
import re
import shutil
import threading
from io import BytesIO
from typing import Any, Dict, List, Optional

import numpy as np
import pymupdf as fitz
from PIL import Image

from app.config import get_settings

# Limit OpenMP threads inside Tesseract subprocesses without mutating os.environ in worker threads
os.environ.setdefault("OMP_THREAD_LIMIT", "1")

logger = logging.getLogger(__name__)

# Map Tesseract 3-letter codes to EasyOCR 2-letter codes
TESS_TO_EASYOCR_LANG = {
    "eng": "en",
    "hin": "hi",
    "spa": "es",
    "fra": "fr",
    "deu": "de",
    "ita": "it",
    "por": "pt",
    "rus": "ru",
    "ara": "ar",
    "chi_sim": "ch_sim",
    "chi_tra": "ch_tra",
    "jpn": "ja",
    "kor": "ko",
}

_EASYOCR_SINGLETON: Optional[Any] = None
_EASYOCR_SINGLETON_KEY: Optional[str] = None
_EASYOCR_LOCK = threading.Lock()
_EASYOCR_READERS: Dict[str, Any] = {}
_EASYOCR_INIT_COUNT: int = 0


def parse_easyocr_langs(langs_str: str) -> List[str]:
    """
    Parse a language specification (e.g. 'eng+hin', 'eng', 'en,hi') into an EasyOCR language list.
    """
    raw_tokens = re.split(r"[+,;\s]+", (langs_str or "").strip())
    mapped: List[str] = []
    for tok in raw_tokens:
        tok_clean = tok.lower().strip()
        if not tok_clean:
            continue
        code = TESS_TO_EASYOCR_LANG.get(tok_clean, tok_clean)
        if code not in mapped:
            mapped.append(code)
    return mapped or ["en"]


def get_easyocr_reader(langs: Optional[List[str]] = None) -> Any:
    """
    Get or create cached EasyOCR reader instance under _EASYOCR_LOCK.
    """
    global _EASYOCR_SINGLETON, _EASYOCR_SINGLETON_KEY, _EASYOCR_INIT_COUNT
    import easyocr

    target_langs = langs or ["en", "hi"]
    key = "+".join(sorted(target_langs))

    with _EASYOCR_LOCK:
        if key in _EASYOCR_READERS:
            return _EASYOCR_READERS[key]

        if all(lang_code in ["en", "hi"] for lang_code in target_langs):
            for existing_key, existing_reader in _EASYOCR_READERS.items():
                existing_parts = existing_key.split("+")
                if "en" in existing_parts and "hi" in existing_parts:
                    return existing_reader

        _EASYOCR_INIT_COUNT += 1
        logger.info(
            "Initializing module-level EasyOCR reader (init_count=%d) for languages: %s",
            _EASYOCR_INIT_COUNT,
            target_langs,
        )
        reader_kwargs: Dict[str, Any] = {"gpu": False}
        if not os.environ.get("EASYOCR_MODULE_PATH") and not os.access(
            os.path.expanduser("~"), os.W_OK
        ):
            os.makedirs("/tmp/.EasyOCR", exist_ok=True)
            reader_kwargs["model_storage_directory"] = "/tmp/.EasyOCR"
        reader = easyocr.Reader(target_langs, **reader_kwargs)
        _EASYOCR_READERS[key] = reader
        _EASYOCR_SINGLETON = reader
        _EASYOCR_SINGLETON_KEY = key
        return reader


def get_ocr_diagnostic() -> str:
    """Return a concise diagnostic summary of available OCR binaries/languages without raising."""
    resolved_provider, resolved_langs = _resolve_ocr_config()
    parts: List[str] = [f"provider={resolved_provider} cfg_langs={resolved_langs}"]
    tess_bin = shutil.which("tesseract")
    if tess_bin:
        try:
            import pytesseract

            langs = pytesseract.get_languages(config="")
            langs_str = ",".join(langs)
            try:
                probe_img = Image.new("RGB", (120, 40), color="white")
                pytesseract.image_to_string(probe_img, lang=resolved_langs)
                parts.append(f"tesseract={tess_bin} langs={langs_str} tess_probe=ok")
            except Exception as probe_exc:
                parts.append(f"tesseract={tess_bin} langs={langs_str} tess_err={probe_exc}")
        except Exception as e:
            parts.append(f"tesseract={tess_bin} tess_err={e}")
    else:
        parts.append("tesseract=missing")

    has_easyocr = importlib.util.find_spec("easyocr") is not None
    parts.append(f"easyocr={'installed' if has_easyocr else 'missing'}")
    return "; ".join(parts)


def _resolve_ocr_config(
    langs: Optional[str] = None,
    provider: Optional[str] = None,
) -> tuple[str, str]:
    """Resolve OCR provider and language specification from explicit args or settings."""
    settings = None
    try:
        settings = get_settings()
    except Exception:
        pass

    if provider is None:
        resolved_provider = (
            getattr(settings, "OCR_PROVIDER", "tesseract").lower() if settings else "tesseract"
        )
    else:
        resolved_provider = provider.lower()

    if langs is None:
        resolved_langs = getattr(settings, "OCR_LANGS", "eng+hin") if settings else "eng+hin"
    else:
        resolved_langs = langs

    return resolved_provider, resolved_langs


def _run_easyocr(pil_img: Image.Image, pno: int, langs: str) -> str:
    """Run EasyOCR on a decoded PIL image."""
    parsed_langs = parse_easyocr_langs(langs)
    reader = get_easyocr_reader(parsed_langs)
    np_img = np.array(pil_img)
    lines = reader.readtext(np_img, detail=0)
    return "\n\n".join(line.strip() for line in lines if line.strip())


def _run_tesseract(pil_img: Image.Image, pno: int, langs: str) -> str:
    """Run Tesseract OCR on a decoded PIL image, falling back to 'eng' on language failure."""
    import pytesseract

    try:
        return pytesseract.image_to_string(pil_img, lang=langs)
    except Exception as e:
        logger.warning(
            "Tesseract OCR failed on page %d with lang=%s: %s; falling back to 'eng'",
            pno,
            langs,
            e,
        )
        return pytesseract.image_to_string(pil_img, lang="eng")


def run_ocr_on_png_bytes(
    img_bytes: bytes,
    pno: int,
    langs: Optional[str] = None,
    provider: Optional[str] = None,
) -> str:
    """
    Decode PNG image bytes and perform OCR using 'tesseract' or 'easyocr' provider.
    Thread-safe because it operates on in-memory bytes rather than a PyMuPDF Page.
    """
    if not img_bytes:
        return ""

    resolved_provider, resolved_langs = _resolve_ocr_config(langs=langs, provider=provider)

    try:
        with Image.open(BytesIO(img_bytes)) as img:
            img.load()
            pil_img = img.copy()
    except Exception as e:
        logger.error("Failed to decode image bytes for page %d: %s", pno, e)
        return ""

    if resolved_provider == "easyocr":
        try:
            text = _run_easyocr(pil_img, pno, resolved_langs)
            if text and text.strip():
                return text
            logger.warning("EasyOCR returned empty text on page %d; falling back to Tesseract", pno)
        except Exception as e:
            logger.error(
                "EasyOCR failed on page %d with langs=%s: %s; falling back to Tesseract",
                pno,
                resolved_langs,
                e,
            )
        try:
            return _run_tesseract(pil_img, pno, resolved_langs)
        except Exception as e2:
            logger.error("Tesseract fallback failed on page %d: %s", pno, e2)
            return ""

    try:
        return _run_tesseract(pil_img, pno, resolved_langs)
    except Exception as e2:
        logger.error("Tesseract OCR fallback to 'eng' failed on page %d: %s", pno, e2)
        # EasyOCR fallback only if Tesseract raises and easyocr is installed
        if importlib.util.find_spec("easyocr") is not None:
            try:
                text = _run_easyocr(pil_img, pno, resolved_langs)
                logger.info("EasyOCR fallback succeeded on page %d", pno)
                return text
            except Exception as e3:
                logger.error("EasyOCR fallback failed on page %d: %s", pno, e3)
                return ""
        return ""


def run_ocr(
    page: fitz.Page,
    pno: int,
    langs: Optional[str] = None,
    provider: Optional[str] = None,
) -> str:
    """
    Perform OCR on a fitz Page using either 'tesseract' or 'easyocr' provider.
    Returns extracted text string.
    """
    try:
        pix = page.get_pixmap(dpi=150)
        img_bytes = pix.tobytes("png")
    except Exception as e:
        logger.error("Failed to render page %d to pixmap: %s", pno, e)
        return ""

    return run_ocr_on_png_bytes(img_bytes, pno, langs=langs, provider=provider)
