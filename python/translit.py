"""Latin-to-Cyrillic transliteration for Russian TTS."""
import re

_ABBREV = {
    "api": "апи", "tts": "тэ тэ эс", "stt": "эс тэ тэ", "llm": "эл эл эм",
    "url": "урл", "http": "эйч ти ти пи", "https": "эйч ти ти пи эс",
    "json": "джейсон", "cli": "си эл ай", "ui": "ю ай", "ux": "ю икс",
    "ai": "эй ай", "ml": "эм эл", "gpu": "джи пи ю", "cpu": "си пи ю",
    "ram": "рэм", "ssh": "эс эс эйч", "mcp": "эм си пи", "vpn": "вэ пэ эн",
    "macos": "макос", "ios": "ай ос", "openchamber": "опенчеймбер",
    "opencode": "опенкод", "github": "гитхаб", "gitlab": "гитлаб",
    "git": "гит", "sql": "эс кю эл", "pdf": "пэ дэ эф", "id": "ай ди",
}

_DIGRAPHS = [
    ("shch", "щ"), ("sch", "щ"), ("sh", "ш"), ("ch", "ч"), ("th", "т"), ("wh", "в"),
    ("ph", "ф"), ("kh", "х"), ("zh", "ж"), ("ya", "я"), ("yu", "ю"),
    ("yo", "ё"), ("ye", "е"), ("oo", "у"), ("ee", "и"), ("ea", "и"),
    ("ai", "эй"), ("ay", "эй"), ("ey", "ей"), ("ou", "ау"), ("ow", "оу"),
    ("ck", "к"), ("qu", "кв"), ("ng", "нг"),
]

_LETTERS = {
    "a": "а", "b": "б", "c": "к", "d": "д", "e": "е", "f": "ф", "g": "г",
    "h": "х", "i": "и", "j": "дж", "k": "к", "l": "л", "m": "м", "n": "н",
    "o": "о", "p": "п", "q": "к", "r": "р", "s": "с", "t": "т", "u": "у",
    "v": "в", "w": "в", "x": "кс", "y": "и", "z": "з",
}


def translit_word(word):
    low = word.lower()
    if low in _ABBREV:
        return _ABBREV[low]
    out, i = [], 0
    while i < len(low):
        if low[i] == "c" and i + 1 < len(low) and low[i + 1] in "eiy":
            out.append("с")
            i += 1
            continue
        for src, dst in _DIGRAPHS:
            if low.startswith(src, i):
                out.append(dst)
                i += len(src)
                break
        else:
            out.append(_LETTERS.get(low[i], low[i]))
            i += 1
    return "".join(out)


def translit_latin(text):
    return re.sub(r"[A-Za-z]+", lambda m: translit_word(m.group(0)), text)
