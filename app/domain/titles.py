import unicodedata

def normalize(text):
    return unicodedata.normalize('NFC', text).strip()

def title_ok(title):
    title = normalize(title)
    if not title or title.startswith('.') or len(title) > 180 or any(x in title for x in ['/', '\\', '\x00', '[[', ']]']) or any(ord(c)<32 for c in title):
        raise ValueError('Use a title of 1–180 characters without paths or brackets')
    return title
