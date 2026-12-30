from normalize import normalize
from translit import translit_latin, translit_word


def test_date_day_month():
    assert normalize("31 декабря") == "тридцать первое декабря"


def test_date_dmy():
    assert normalize("31.12.2026") == "тридцать первое декабря две тысячи двадцать шесть"


def test_signed_temperature():
    assert normalize("-3°C") == "минус три градусов"


def test_positive_temperature():
    assert normalize("+5°C") == "плюс пять градусов"


def test_time():
    assert normalize("14:30") == "четырнадцать тридцать"


def test_decimals():
    assert normalize("3.14") == "три целых четырнадцать сотых"
    assert normalize("1.5") == "одна с половиной"
    assert normalize("2,5") == "две с половиной"


def test_percents():
    assert normalize("50%") == "пятьдесят процентов"
    assert normalize("3.5%") == "три с половиной процента"
    assert normalize("12.5%") == "двенадцать с половиной процента"


def test_markdown_urls_emoji_stripped():
    out = normalize("**Привет** [мир](https://example.com) 😀 https://example.org")
    assert "*" not in out
    assert "http" not in out
    assert "😀" not in out
    assert "Привет" in out
    assert "мир" in out
    assert "ссылка" in out


def test_empty_and_emoji_only():
    assert normalize("") == ""
    assert normalize("   ") == ""
    assert normalize("😀🎉🔥") == ""
    assert normalize("```python\nprint(1)\n```") == ""


def test_translit_abbreviations():
    assert translit_word("API") == "апи"
    assert translit_word("TTS") == "тэ тэ эс"
    assert translit_word("OpenChamber") == "опенчеймбер"
    assert translit_word("Whisper") == "виспер"


def test_translit_mixed_sentence():
    assert translit_latin("Привет, API и OpenChamber!") == "Привет, апи и опенчеймбер!"
    assert translit_latin("Hello, API") == "хелло, апи"
