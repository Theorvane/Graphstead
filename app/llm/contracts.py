"""Pure typed admission inputs, not reusable authorization capabilities."""
from dataclasses import dataclass, field
import hashlib
import re
from urllib.parse import urlsplit
from uuid import UUID


class ConnectorError(Exception):
    """Fixed local codes only; never includes a provider response or credential."""
    CODES = {'disabled', 'configuration', 'consent', 'budget', 'busy', 'timeout',
             'transport', 'auth', 'quota', 'response', 'incomplete'}

    def __init__(self, code):
        self.code = code if type(code) is str and code in self.CODES else 'transport'
        super().__init__(self.code)


def fail(code):
    """Raise only a fresh fixed-code error, including inside a caller's except.

    Bare re-raise after detachment preserves type/traceback without reattaching
    the active exception. This is diagnostic graph hygiene, not memory erasure.
    """
    error = ConnectorError(code)
    try:
        raise error from None
    except ConnectorError:
        error.__context__ = None
        error.__cause__ = None
        raise


@dataclass(frozen=True)
class Destination:
    approval_id: str
    url: str

    def validate(self):
        try:
            UUID(self.approval_id)
            url = urlsplit(self.url)
            host = url.hostname or ''
            # Deliberately narrow mock dialect. No URL credentials, IP aliases,
            # query, fragments, normalization or user-controlled path joining.
            if (url.scheme != 'https' or not re.fullmatch(r'[a-z0-9]+(?:[.-][a-z0-9]+)*', host)
                    or not any(c.isalpha() for c in host) or not host.endswith('.invalid')
                    or url.port not in (None, 443, 8443) or url.username is not None
                    or url.password is not None or url.query or url.fragment
                    or url.path != '/v1/chat/completions' or '\\' in self.url
                    or any(c.isspace() for c in self.url)):
                raise ValueError()
            if self.url != f'https://{host}' + (f':{url.port}' if url.port else '') + url.path:
                raise ValueError()
        except (ValueError, TypeError, AttributeError):
            fail('configuration')


@dataclass(frozen=True)
class Model:
    name: str
    tokenizer: str
    dialect: str = 'chat-completions-text-v1'
    capabilities: frozenset[str] = frozenset({'text'})
    dimension: int | None = None

    def validate(self):
        if (not isinstance(self.name, str) or not isinstance(self.tokenizer, str)
                or not re.fullmatch(r'[A-Za-z0-9_./:-]{1,128}', self.name)
                or not re.fullmatch(r'[A-Za-z0-9_.:-]{1,128}', self.tokenizer)
                or self.dialect != 'chat-completions-text-v1'
                or type(self.capabilities) is not frozenset
                or self.capabilities != frozenset({'text'}) or self.dimension is not None):
            raise ConnectorError('configuration')


@dataclass(frozen=True)
class Source:
    note_id: str
    revision: int
    sha256: str
    text: str = field(repr=False)

    def validate(self):
        try:
            UUID(self.note_id)
            if (not isinstance(self.text, str) or len(self.text.encode('utf-8')) > 65536
                    or type(self.revision) is not int or self.revision < 1
                    or self.sha256 != hashlib.sha256(self.text.encode('utf-8')).hexdigest()):
                raise ValueError()
        except (ValueError, TypeError, AttributeError, UnicodeError):
            fail('configuration')


@dataclass(frozen=True)
class Request:
    workspace_id: str
    purpose: str
    sources: tuple[Source, ...]
    question: str = field(repr=False)

    def validate(self):
        try:
            UUID(self.workspace_id)
            if (self.purpose not in {'chat', 'wiki-extraction'} or type(self.sources) is not tuple
                    or not 1 <= len(self.sources) <= 8 or any(type(s) is not Source for s in self.sources)
                    or len({s.note_id for s in self.sources}) != len(self.sources)
                    or not isinstance(self.question, str) or len(self.question.encode('utf-8')) > 65536):
                raise ValueError()
            for source in self.sources: source.validate()
        except (ValueError, TypeError, AttributeError, UnicodeError):
            fail('configuration')


@dataclass(frozen=True)
class Consent:
    """Snapshot checked by the injected LIVE authorizer at both boundaries.

    Constructing this object grants nothing. Production signature/custody/DB
    authorization is not implemented, and the mock adapter is not integrated.
    """
    workspace_id: str
    purpose: str
    destination: Destination
    model: Model
    sources: tuple[tuple[str, int, str], ...]
    version: int
    expires: float

    def matches(self, request, destination, model, now):
        return (self.workspace_id == request.workspace_id and self.purpose == request.purpose
                and self.destination == destination and self.model == model
                and self.sources == tuple((s.note_id, s.revision, s.sha256) for s in request.sources)
                and type(self.version) is int and self.version > 0 and now < self.expires)
