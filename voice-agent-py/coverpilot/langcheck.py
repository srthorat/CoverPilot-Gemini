"""Is a reply in the language the customer chose? A cheap, offline check used to keep Hindi and Marathi answers in
Devanagari and in the right one of the two. Hindi and Marathi share the script, so a few common words that only one of
them uses tell them apart. Mirrors omni_browse/src/lib/script-check.ts (the browser tests use that copy)."""

from __future__ import annotations

import re

_DEVANAGARI = re.compile(r"[ऀ-ॿ]")
_LATIN = re.compile(r"[A-Za-z]")

# Product words and names that stay in English letters in a Hindi or Marathi answer.
_KEEP_ENGLISH = re.compile(
    r"\b(rider|riders|premium|free[- ]?look|section|irdai|nexasure|omnicb|mwpa|pan|aadhaar|kyc|nominee|appointee|ok|"
    r"guardian|integrity|ci|atpd|upi|otp|pin|gst|uin)\b",
    re.IGNORECASE,
)

_HINDI_WORDS = {
    "है", "हैं", "आप", "आपका", "आपकी", "आपके", "नहीं", "सकते", "सकता", "सकती", "और", "यह", "लिए", "करें", "कीजिए",
    "होगा", "होगी", "हूँ", "हूं", "मैं", "था", "थी", "कितना", "कितनी", "कितने", "क्या", "कौन", "होता", "होती", "होते",
    "मुझे", "मेरी", "मेरे", "मेरा", "कैसे", "चाहिए", "वाली", "वाला", "जाए", "जाता", "करना", "रहा", "रही", "बताइए", "मिलता",
    "मिलती", "भी", "पर", "में", "को", "से", "के", "की",
}
_MARATHI_WORDS = {
    "आहे", "आहेत", "आणि", "तुम्ही", "तुमचा", "तुमची", "तुमचे", "तुमच्या", "नाही", "शकता", "मध्ये", "साठी", "करा",
    "होईल", "मी", "होते", "तुम्हाला", "आपल्या", "आपण", "किती", "म्हणजे", "काय", "कोण", "होऊ", "शकतो", "शकते", "झाली",
    "झाले", "असतो", "असते", "असतात", "घ्यावे", "मिळते", "मिळतो", "मला", "माझ्या", "माझा", "माझी", "माझे", "करायचा",
    "करायची", "सांगा", "विसरलो", "येईल", "लागते", "लागतो", "करावे", "यांचा", "त्याचा", "ते", "हे", "ला", "चा", "ची", "चे",
}
# Marathi attaches these to the noun before them (रायडरमध्ये, प्रीमियमसाठी, रुग्णालयातील), so a whole-word list misses them.
_MARATHI_SUFFIXES = ("मध्ये", "साठी", "ातील", "ाचा", "ाची", "ाचे", "ांचा", "ांची", "ांचे")
_SPLIT = re.compile(r"[\s,.!?;:()\"'।|/-]+")

# Too short to judge ("Sure." or a bare number); never retried.
MIN_LETTERS = 12

# Spoken Hindi and Marathi mix in English nouns on purpose ("hospital cash rider details अभी निकाल रहा हूँ" is about 45%
# Devanagari), so the line is drawn well below that: an English sentence is 0%, and a few English words are not a failure.
MIN_SHARE = 0.35

REMINDER = {
    "hi": (
        "[Reply language for this answer: Hindi in Devanagari script, even though the knowledge notes above are in English. "
        "Do not answer in English or Marathi; only product words such as rider, premium and free look stay in English letters. "
        "Keep the same length limit.]"
    ),
    "mr": (
        "[Reply language for this answer: Marathi in Devanagari script, even though the knowledge notes above are in English. "
        "Do not answer in English or Hindi; only product words such as rider, premium and free look stay in English letters. "
        "Keep the same length limit.]"
    ),
}

RETRY_REMINDER = {
    "hi": "[Your previous draft was not in Hindi. Answer again, entirely in Hindi in Devanagari script.]",
    "mr": "[Your previous draft was not in Marathi. Answer again, entirely in Marathi in Devanagari script.]",
}


def devanagari_share(text: str) -> float:
    cleaned = _KEEP_ENGLISH.sub(" ", text)
    dev = len(_DEVANAGARI.findall(cleaned))
    lat = len(_LATIN.findall(cleaned))
    return 0.0 if dev + lat == 0 else dev / (dev + lat)


# Romanised (Latin-letter) Hindi and Marathi function words, as a recogniser writes them. Only words an English sentence
# does not use: "to", "is", "a" and the like are left out on purpose.
_ROMAN_MARKERS = {
    "hai", "hain", "ho", "hota", "hoti", "hote", "kya", "kitna", "kitni", "kitne", "kaun", "ke", "ka", "ki", "liye",
    "mein", "mera", "meri", "mere", "mujhe", "aap", "aapka", "aapki", "nahi", "nahin", "kar", "karna", "karein",
    "kijiye", "batao", "bataiye", "sakta", "sakti", "sakte", "ban", "jaye", "jaaye", "kaise", "kyun", "kyu", "aur",
    "yeh", "ye", "woh", "wo", "hum", "main", "mhanje", "kay", "ahe", "aahe", "tumhi", "tumhala", "mala", "majhya",
    "majha", "kasa", "kiti", "pahije", "tumcha", "tumchi", "ani",
}


def looks_romanised(text: str) -> bool:
    """True when a Latin-letter sentence is spoken Hindi or Marathi: at least two romanised function words, a third or
    more of the words. English questions do not reach this bar."""
    tokens = [t for t in _SPLIT.split(text.lower()) if t]
    if not tokens or _DEVANAGARI.search(text):
        return False
    hits = sum(1 for t in tokens if t in _ROMAN_MARKERS)
    return hits >= 2 and hits / len(tokens) >= 0.33


def marker_counts(text: str) -> tuple[int, int]:
    """(Hindi marker words, Marathi marker words) found in the text."""
    hi = mr = 0
    for token in _SPLIT.split(text):
        if token in _HINDI_WORDS:
            hi += 1
        if token in _MARATHI_WORDS or (len(token) > 5 and token.endswith(_MARATHI_SUFFIXES)):
            mr += 1
    return hi, mr


def guess_language(text: str) -> str:
    """'hi', 'mr' or 'unknown' from words only one of the two languages uses."""
    hi, mr = marker_counts(text)
    if hi == mr:
        return "unknown"
    return "hi" if hi > mr else "mr"


def check_reply(text: str, expected: str) -> tuple[bool, str]:
    """(ok, why). expected is 'hi', 'mr' or 'en'. For Hindi/Marathi a reply passes when it is mostly Devanagari and
    the other language's words do not outnumber the expected one's. For English (the Gemini Live model has been
    seen to drift into Hindi on its own even with an English screen and an English system prompt and language
    config -- live 26 Nov 2026, no Devanagari anywhere in the triggering customer turn) a reply passes when it is
    NOT mostly Devanagari; the same MIN_SHARE line is used in both directions."""
    t = text.strip()
    letters = len(_DEVANAGARI.findall(t)) + len(_LATIN.findall(t))
    if letters < MIN_LETTERS:
        return True, "too short to judge"
    share = devanagari_share(t)
    if expected == "en":
        return (True, "ok") if share < MIN_SHARE else (False, f"script {round(share * 100)}% Devanagari")
    if share < MIN_SHARE:
        return False, f"script {round(share * 100)}% Devanagari"
    guess = guess_language(t)
    if guess not in ("unknown", expected):
        return False, f"wrong language ({guess})"
    return True, "ok"


def expected_reply_language(screen_lang: str, user_text: str) -> str | None:
    """Which Indian language the answer must be in, or None when no check applies.

    The screen language is the only signal (changed 26 Nov 2026): this used to also answer in Hindi or Marathi
    whenever the recognised text contained Devanagari, even on an English screen -- a customer on an English
    screen had a reply come back entirely in Marathi with no visible reason, since the only signal (a stray
    Devanagari word or an ASR quirk in the transcript) is invisible on screen. On a Hindi or Marathi screen the
    screen language still always decides (it is an explicit choice, it also steers the speech recogniser, and
    the recogniser sometimes writes a Marathi sentence with Hindi words -- measured -- so the words heard must
    not flip the language of the answer); a customer who wants the other language switches the language button.
    `user_text` is accepted for call-site compatibility but no longer consulted."""
    return screen_lang if screen_lang in ("hi", "mr") else None
