"""Russian text normalization: numbers, dates, times, units, markdown/urls/emoji."""
import re

_UNITS_M = ["ноль", "один", "два", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять"]
_UNITS_F = ["ноль", "одна", "две", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять"]
_TEENS = ["десять", "одиннадцать", "двенадцать", "тринадцать", "четырнадцать",
          "пятнадцать", "шестнадцать", "семнадцать", "восемнадцать", "девятнадцать"]
_TENS = ["", "", "двадцать", "тридцать", "сорок", "пятьдесят", "шестьдесят",
         "семьдесят", "восемьдесят", "девяносто"]
_HUNDREDS = ["", "сто", "двести", "триста", "четыреста", "пятьсот", "шестьсот",
             "семьсот", "восемьсот", "девятьсот"]
_ORD_M = ["", "первый", "второй", "третий", "четвёртый", "пятый", "шестой", "седьмой",
          "восьмой", "девятый", "десятый", "одиннадцатый", "двенадцатый", "тринадцатый",
          "четырнадцатый", "пятнадцатый", "шестнадцатый", "семнадцатый", "восемнадцатый",
          "девятнадцатый", "двадцатый", "двадцать первый", "двадцать второй", "двадцать третий",
          "двадцать четвёртый", "двадцать пятый", "двадцать шестой", "двадцать седьмой",
          "двадцать восьмой", "двадцать девятый", "тридцатый", "тридцать первый"]
_MONTHS = ("января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря")
_MONTH_NAMES = ["", "января", "февраля", "марта", "апреля", "мая", "июня", "июля",
                "августа", "сентября", "октября", "ноября", "декабря"]


def _plural(n, one, few, many):
    n = abs(n) % 100
    if 11 <= n <= 14:
        return many
    n %= 10
    if n == 1:
        return one
    if 2 <= n <= 4:
        return few
    return many


def _three(n, fem=False):
    out = []
    h, n = divmod(n, 100)
    if h:
        out.append(_HUNDREDS[h])
    if n >= 20:
        t, n = divmod(n, 10)
        out.append(_TENS[t])
        if n:
            out.append((_UNITS_F if fem else _UNITS_M)[n])
    elif n >= 10:
        out.append(_TEENS[n - 10])
    elif n:
        out.append((_UNITS_F if fem else _UNITS_M)[n])
    return " ".join(out)


def int_words(n, fem=False):
    if n == 0:
        return "ноль"
    sign = "минус " if n < 0 else ""
    n = abs(n)
    parts = []
    for div, forms, is_fem in (
        (1_000_000_000, ("миллиард", "миллиарда", "миллиардов"), False),
        (1_000_000, ("миллион", "миллиона", "миллионов"), False),
        (1_000, ("тысяча", "тысячи", "тысяч"), True),
    ):
        q, n = divmod(n, div)
        if q:
            parts.append(_three(q, is_fem))
            parts.append(_plural(q, *forms))
    if n:
        parts.append(_three(n, fem))
    return sign + " ".join(p for p in parts if p)


def ordinal_neuter(n):
    word = _ORD_M[n] if 0 < n < len(_ORD_M) else int_words(n)
    if word.endswith(("ый", "ой")):
        word = word[:-2] + "ое"
    elif word.endswith("ий"):
        word = word[:-2] + "ье"
    return word


def _decimal_words(s):
    whole, frac = s.replace(",", ".").split(".")
    frac = frac.rstrip("0") or "0"
    whole_w = int_words(int(whole), fem=True)
    if len(frac) == 1 and frac == "5":
        return f"{whole_w} с половиной"
    denom = {1: ("десятая", "десятых"), 2: ("сотая", "сотых"), 3: ("тысячная", "тысячных")}.get(
        len(frac), ("десятитысячная", "десятитысячных"))
    frac_w = int_words(int(frac), fem=True)
    if len(frac) == 1 and frac == "1":
        return f"{whole_w} целая одна десятая"
    if len(frac) == 1 and frac == "2":
        return f"{whole_w} целых две десятых"
    return f"{whole_w} целых {frac_w} {denom[1]}"


def strip_markup(text):
    """Remove markdown, urls and emoji/symbols that should not be spoken."""
    t = text
    t = re.sub(r"```.*?```", " ", t, flags=re.S)
    t = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", t)
    t = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"https?://\S+", " ", t)
    t = re.sub(r"`([^`]*)`", r"\1", t)
    t = re.sub(r"[*_#>|~]+", " ", t)
    t = re.sub(r"^[ \t]*[-•]\s+", " ", t, flags=re.M)
    t = re.sub(r"[^\w\s.,!?;:()\"'«»—–\-+%№/\\]", " ", t)
    return re.sub(r"\s+", " ", t).strip()


def normalize(text):
    t = text
    # markdown / urls / code
    t = re.sub(r"```.*?```", " ", t, flags=re.S)
    t = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", t)
    t = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"https?://\S+", " ссылка ", t)
    t = re.sub(r"`([^`]*)`", r"\1", t)
    t = re.sub(r"[*_#>|~]+", " ", t)
    t = re.sub(r"^[ \t]*[-•]\s+", " ", t, flags=re.M)
    # normalize minus/dashes and units before symbol stripping
    t = t.replace("−", "-").replace("–", "-").replace("—", " - ")
    t = re.sub(r"°\s*[CС]", " градусов", t)
    t = re.sub(r"\bкм/ч\b", "километров в час", t, flags=re.I)
    t = re.sub(r"\bм/с\b", "метров в секунду", t, flags=re.I)
    # emoji and non-speech symbols
    t = re.sub(r"[^\w\s.,!?;:()\"'«»—–\-+%№/\\]", " ", t)
    # dates dd.mm.yyyy
    def dmy(m):
        d, mo, y = int(m.group(1)), int(m.group(2)), m.group(3)
        if not 1 <= mo <= 12:
            return m.group(0)
        return f"{ordinal_neuter(d)} {_MONTH_NAMES[mo]} {int_words(int(y))}"
    t = re.sub(r"\b(\d{1,2})\.(\d{1,2})\.(\d{2,4})\b", dmy, t)
    # day month
    t = re.sub(r"\b(\d{1,2})\s+(" + _MONTHS + r")\b",
               lambda m: f"{ordinal_neuter(int(m.group(1)))} {m.group(2)}", t)
    # time hh:mm
    t = re.sub(r"\b(\d{1,2}):(\d{2})\b",
               lambda m: f"{int_words(int(m.group(1)))} {int_words(int(m.group(2)))}", t)
    # signed numbers
    t = re.sub(r"(?<![\w])([+-])\s*(\d+(?:[.,]\d+)?)",
               lambda m: ("плюс " if m.group(1) == "+" else "минус ") +
               (_decimal_words(m.group(2)) if re.search(r"[.,]", m.group(2)) else int_words(int(m.group(2)))), t)

    # percentages
    def pct(m):
        s = m.group(1)
        if re.search(r"[.,]", s):
            return _decimal_words(s) + " процента"
        n = int(s)
        return f"{int_words(n)} {_plural(n, 'процент', 'процента', 'процентов')}"
    t = re.sub(r"(\d+(?:[.,]\d+)?)\s*%", pct, t)
    # decimals
    t = re.sub(r"\b\d+[.,]\d+\b", lambda m: _decimal_words(m.group(0)), t)
    # integers
    t = re.sub(r"\b\d+\b", lambda m: int_words(int(m.group(0))), t)
    # degree symbol leftovers
    t = t.replace("°", " градусов")
    t = re.sub(r"\s+", " ", t).strip()
    t = re.sub(r"\s+([.,!?;:])", r"\1", t)
    return t
