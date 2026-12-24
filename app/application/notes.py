"""Canonical note commands shared by replaceable server transports."""
from typing import Protocol, TypedDict

class SaveResult(TypedDict):
    id: str

class CanonicalNote(TypedDict):
    title: str
    body: str

class NoteReader(Protocol):
    def __call__(self, note_id: str) -> CanonicalNote: ...

class NoteWriter(Protocol):
    def __call__(self, title: str, body: str, note_id: str | None = None,
                 expected: int | None = None, deleted: bool = False) -> str: ...

class NoteService:
    def __init__(self, writer: NoteWriter, reader: NoteReader):
        self.writer, self.reader = writer, reader

    def create(self, body: dict) -> SaveResult:
        return {'id': self.writer(str(body.get('title', '')), str(body.get('body', '')))}

    def update(self, note_id: str, body: dict) -> SaveResult:
        return {'id': self.writer(str(body.get('title', '')), str(body.get('body', '')), note_id, body.get('rev'))}

    def delete(self, note_id: str, body: dict) -> dict:
        note = self.reader(note_id)
        self.writer(note['title'], note['body'], note_id, body.get('rev'), deleted=True)
        return {'ok': True}
