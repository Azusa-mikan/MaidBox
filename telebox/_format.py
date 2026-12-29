from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from html import escape, unescape
from html.parser import HTMLParser

from ._model_base import MessageEntity, _int
from .enums import ParseMode

_MD = {'**': 'bold', '__': 'italic', '--': 'underline', '~~': 'strikethrough', '||': 'spoiler',
       '`': 'code', '```': 'pre'}
_HTML = {'b': 'bold', 'strong': 'bold', 'i': 'italic', 'em': 'italic', 'u': 'underline', 'ins': 'underline',
         's': 'strikethrough', 'strike': 'strikethrough', 'del': 'strikethrough', 'spoiler': 'spoiler',
         'tg-spoiler': 'spoiler', 'span': 'spoiler', 'code': 'code', 'pre': 'pre', 'blockquote': 'blockquote',
         'a': 'text_link', 'emoji': 'custom_emoji', 'tg-emoji': 'custom_emoji'}
_TAG = r'''</?[a-zA-Z][\w-]*(?:[^<>"']|"[^"]*"|'[^']*')*>'''
_LINK = re.compile(r'\[([^\[\]\n]+)\]\(([^()\s]+)\)')
_MD_TOKEN = r'```|`|\*\*|__|--|~~|\|\||\\[\\*_~`|\[\]<>()-]|\[[^\[\]\n]+\]\([^()\s]+\)'
_USER_LINK = re.compile(r'tg://user\?id=([0-9]+)\Z')
_EMOJI_LINK = re.compile(r'tg://emoji\?id=([0-9]{1,19})\Z')


def _units(text: str) -> int:
    return len(text.encode('utf-16-le')) // 2


def _entity_text(text: str, entity: MessageEntity) -> str:
    if not isinstance(entity, MessageEntity):
        raise TypeError('expected MessageEntity')
    data = text.encode('utf-16-le')
    start, end = _entity_span(data, entity)
    return data[start:end].decode('utf-16-le')


def _entity_span(data: bytes, entity: MessageEntity) -> tuple[int, int]:
    offset, length = _int(entity.offset, 0), _int(entity.length, 1)
    start, end = 2 * offset, 2 * (offset + length)
    if end > len(data):
        raise ValueError('entity is outside the text')
    if any(0 < point < len(data) and 0xDC <= data[point + 1] <= 0xDF for point in (start, end)):
        raise ValueError('entity cuts a UTF-16 surrogate pair')
    return start, end


class _Tag(HTMLParser):
    def __init__(self, raw: str):
        super().__init__(convert_charrefs=False)
        self.name = ''
        self.attrs = {}
        self.close = False
        self.feed(raw)

    def handle_starttag(self, tag, attrs):
        self.name, self.attrs = tag, dict(attrs)

    def handle_endtag(self, tag):
        self.name, self.close = tag, True

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)


@dataclass(slots=True)
class _Marker:
    token: str
    kind: str
    index: int
    attrs: dict = field(default_factory=dict)


def _link(url: str) -> tuple[str, dict]:
    if user := _USER_LINK.fullmatch(url):
        return 'text_mention', {'user_id': int(user[1])}
    if emoji := _EMOJI_LINK.fullmatch(url):
        return 'custom_emoji', {'document_id': int(emoji[1])}
    return 'text_link', {'url': url}


def _parse(text: str, markdown: bool, html: bool) -> tuple[str, list[MessageEntity]]:
    pattern = '|'.join(part for enabled, part in ((html, _TAG), (markdown, _MD_TOKEN)) if enabled)
    decode = unescape if html else str
    parts: list[str] = []
    stack: list[_Marker] = []
    pairs: list[tuple[_Marker, int]] = []
    last = 0
    for match in re.finditer(pattern, text):
        start, last_end = match.span()
        parts.append(decode(text[last:start]))
        last = last_end
        token = match[0]
        tag = _Tag(token) if html and token.startswith('<') else None
        key = tag.name if tag else token
        top = stack[-1] if stack else None
        if top and key == top.token and (tag is None or tag.close):
            pairs.append((stack.pop(), len(parts)))
            parts.append('')
            continue
        if top and top.kind in {'code', 'pre'}:
            if tag and key == 'code' and top.token == 'pre':
                lang = tag.attrs.get('class') or ''
                if lang.startswith('language-'):
                    top.attrs['language'] = lang[9:]
                parts.append('')
            else:
                parts.append(decode(token))
            continue
        if tag:
            attrs = tag.attrs
            kind = _HTML.get(key)
            options = {}
            if key == 'br' and not tag.close:
                parts.append('\n')
                continue
            if key == 'span' and 'tg-spoiler' not in (attrs.get('class') or '').split():
                kind = None
            if key == 'a' and not tag.close:
                kind, options = _link(attrs['href']) if attrs.get('href') else (None, {})
            elif key in ('emoji', 'tg-emoji') and not tag.close:
                ident = attrs.get('emoji-id') or attrs.get('id')
                if ident and re.fullmatch(r'[0-9]{1,19}', ident):
                    options['document_id'] = int(ident)
                else:
                    kind = None
            elif key == 'blockquote' and 'expandable' in attrs:
                options['collapsed'] = True
            elif key == 'pre':
                options['language'] = attrs.get('language') or ''
            if kind and not tag.close:
                stack.append(_Marker(key, kind, len(parts), options))
        elif token in _MD:
            options = {}
            if token == '```':
                language = re.match(r'([a-zA-Z][\w+-]*)?\r?\n', text[last:])
                options['language'] = language[1] or '' if language else ''
                if language:
                    last += language.end()
            # Keep the raw opener until a corresponding closing delimiter is found.
            stack.append(_Marker(token, _MD[token], len(parts), options))
            parts.append(text[start:last])
            continue
        elif token.startswith('\\'):
            parts.append(token[1:])
            continue
        elif link := _LINK.fullmatch(token):
            kind, options = _link(decode(link[2]))
            label, nested = _parse(link[1], True, html)
            marker = _Marker('', kind, len(parts), options)
            parts.append('')
            if nested:
                # Place zero-width boundaries around the label's nested spans.
                ends = {0, _units(label)}
                for entity in nested:
                    ends.update((entity.offset, entity.offset + entity.length))
                data = label.encode('utf-16-le')
                boundaries = {}
                previous = 0
                for end in sorted(ends):
                    parts.append(data[previous * 2:end * 2].decode('utf-16-le'))
                    boundaries[end] = len(parts)
                    parts.append('')
                    previous = end
                for entity in nested:
                    pairs.append((_Marker('', str(entity.type), boundaries[entity.offset],
                                          {key: getattr(entity, key) for key in ('url', 'user_id', 'document_id',
                                           'language', 'collapsed') if getattr(entity, key) is not None}),
                                  boundaries[entity.offset + entity.length]))
            else:
                parts.append(label)
            pairs.append((marker, len(parts)))
            parts.append('')
            continue
        parts.append(decode(token))
    parts.append(decode(text[last:]))
    for marker, _ in pairs:
        parts[marker.index] = ''
    offsets = [0]
    for part in parts:
        offsets.append(offsets[-1] + _units(part))
    entities = [MessageEntity(marker.kind, offsets[marker.index], offsets[end] - offsets[marker.index], **marker.attrs)
                for marker, end in pairs if offsets[end] > offsets[marker.index]]
    entities.sort(key=lambda entity: (entity.offset, -entity.length))
    return ''.join(parts), entities


def _format(text: str, parse_mode: ParseMode | str | None, entities: Sequence[MessageEntity] | None,
            *, field_name: str = 'text', entities_name: str = 'entities') -> dict:
    if not isinstance(text, str):
        raise TypeError(f'expected {field_name} to be str')
    mode = ParseMode.DEFAULT if parse_mode is None else ParseMode(parse_mode)
    if entities is None and isinstance(text, RichText) and mode == ParseMode.DEFAULT:
        entities = text._entities
    if entities is not None:
        if mode not in (ParseMode.DEFAULT, ParseMode.DISABLED):
            raise ValueError('use parse_mode or explicit entities, not both')
    elif mode != ParseMode.DISABLED:
        text, entities = _parse(text, mode in (ParseMode.DEFAULT, ParseMode.MARKDOWN),
                                mode in (ParseMode.DEFAULT, ParseMode.HTML))
    result = {field_name: str(text)}
    if entities is not None:
        if not isinstance(entities, Sequence) or isinstance(entities, (str, bytes)):
            raise TypeError('expected a sequence of MessageEntity')
        data = text.encode('utf-16-le')
        encoded = []
        for entity in entities:
            if not isinstance(entity, MessageEntity):
                raise TypeError('expected MessageEntity')
            _entity_span(data, entity)
            encoded.append(entity._wire())
        result[entities_name] = encoded
    return result


def _markers(entity: MessageEntity, html: bool) -> tuple[str, str] | None:
    kind = entity.type
    if kind in ('text_link', 'text_mention'):
        url = entity.url if kind == 'text_link' else f'tg://user?id={entity.user_id}'
        if not url:
            return None
        return (f'<a href="{escape(url, quote=True)}">', '</a>') if html else ('[', f']({url})')
    if kind == 'custom_emoji' and entity.document_id is not None:
        if html:
            return f'<tg-emoji emoji-id="{entity.document_id}">', '</tg-emoji>'
        return '[', f'](tg://emoji?id={entity.document_id})'
    if kind == 'blockquote':
        return ('<blockquote expandable>' if entity.collapsed else '<blockquote>'), '</blockquote>'
    if not html:
        if kind == 'pre':
            return '```' + (entity.language or '') + '\n', '```'
        return next(((mark, mark) for mark, tag in _MD.items() if tag == kind), None)
    if kind == 'pre' and entity.language:
        return f'<pre><code class="language-{escape(entity.language, quote=True)}">', '</code></pre>'
    tag = {'bold': 'b', 'italic': 'i', 'underline': 'u', 'strikethrough': 's', 'spoiler': 'tg-spoiler',
           'code': 'code', 'pre': 'pre'}.get(kind)
    return (f'<{tag}>', f'</{tag}>') if tag else None


def _render(text: str, entities: tuple[MessageEntity, ...], html: bool) -> str:
    data = text.encode('utf-16-le')
    if not data:
        return text
    points = {0, len(data) // 2}
    spans = []
    for entity in entities:
        first, last = entity.offset, entity.offset + entity.length
        marks = _markers(entity, html)
        if marks and 0 <= first < last <= len(data) // 2:
            try:
                _entity_span(data, entity)
            except ValueError:
                continue
            points.update((first, last))
            spans.append((first, last, marks, entity.type in ('code', 'pre')))
    spans.sort(key=lambda span: (span[0], -span[1]))
    parts = []
    opened = []
    ordered = sorted(points)
    for start, end in zip(ordered, ordered[1:]):
        active = [index for index, span in enumerate(spans) if span[0] <= start < span[1]]
        common = 0
        while common < min(len(opened), len(active)) and opened[common] == active[common]:
            common += 1
        parts.extend(spans[index][2][1] for index in reversed(opened[common:]))
        parts.extend(spans[index][2][0] for index in active[common:])
        chunk = data[start * 2:end * 2].decode('utf-16-le')
        if html:
            chunk = escape(chunk, quote=False)
        elif not any(spans[index][3] for index in active):
            chunk = re.sub(r'([\\*_~`|\[\]<>-])', r'\\\1', chunk)
        parts.append(chunk)
        opened = active
    parts.extend(spans[index][2][1] for index in reversed(opened))
    return ''.join(parts)


class RichText(str):
    """Plain Telegram text with local HTML and Markdown views of its entities."""

    __slots__ = ('_entities',)
    _entities: tuple[MessageEntity, ...]

    def __new__(cls, text: str, entities: Sequence[MessageEntity] = ()):
        self = super().__new__(cls, text)
        self._entities = tuple(entities)
        return self

    @property
    def html(self) -> str:
        return _render(self, self._entities, True)

    @property
    def markdown(self) -> str:
        return _render(self, self._entities, False)


class Link(str):
    """Formatted link usable in string interpolation, with a callable label override."""

    def __new__(cls, url: str, text: str, style: ParseMode | str = ParseMode.HTML):
        mode = ParseMode(style)
        kind, options = _link(url)
        rich = RichText(text, [MessageEntity(kind, 0, _units(text), **options)])
        value = rich.markdown if mode == ParseMode.MARKDOWN else str(rich) if mode == ParseMode.DISABLED else rich.html
        self = super().__new__(cls, value)
        self._url, self._text, self._style = url, text, mode
        return self

    def __call__(self, text: str | None = None, style: ParseMode | str | None = None) -> Link:
        return Link(self._url, self._text if text is None else text, self._style if style is None else style)
