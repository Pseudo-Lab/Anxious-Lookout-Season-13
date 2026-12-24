"""References to an attachment page inside text (#106): finding them, and removing them from everything public.

Private text keeps `[p.12](attachment:<id>#page=12)`. A public document, material or post shows `p.12` instead of
the whole reference, label included: a label may carry the file name. No lookup is made, so an owned, deleted,
unknown or foreign id all give the same result. Publishing and every public read use the same functions, so old
snapshots come out clean too.

**Anything not surely resolved is not published.** The rewriting below knows the usual forms. What it produced is then
compared with what a CommonMark parser reads in the original (`_check`): the same visible text, with every link to an
attachment reduced to its page. A difference, or an address left inside link syntax, is Unresolved: publishing answers
422 (`UNRESOLVED`) and a public read of an old snapshot shows WITHHELD instead of the text.
"""
from html import unescape
import json
import re
from uuid import NAMESPACE_URL, uuid5

from markdown_it import MarkdownIt

UUID = r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
# Also run by PostgreSQL (~*) to find public text that needs the Python functions below.
# The last part is the state query (?ids=a,b); a second address inside it starts a match of its own. White space is
# spelled out and case ignored for ASCII only, because Python and PostgreSQL differ beyond that.
ADDRESS = (r'(?:attachment:(?://)?|/api/research/(?:agent/v1/)?attachments(?:/|/?\?(?:(?!/api/research/)[^]["\'()<>` \t\n\r\f\v])*))' + UUID)
CORE = re.compile(ADDRESS, re.IGNORECASE | re.ASCII)
# For PostgreSQL, on a stored post as JSON text: every release whose readers may see other text than it holds. The links
# of a post are read as a browser does (loosened), which SQL cannot do, so any link written with escapes counts.
CANDIDATE = ADDRESS + r'|"link": "(?:[^"\\]|\\.)*(?:%[2-7][0-9a-f]|&(?:#|[a-z0-9]+;)|\\\\)'
SCHEME = re.compile(r'attachment:(?://)?(' + UUID + r')([?#][^\s<>"\'`()\[\]]*)?', re.IGNORECASE)
QUERY = re.compile(r'/api/research/[^?]*\?', re.IGNORECASE)
QUERY_REST = re.compile(r'[^\s<>"\'`()\[\]\x7f-\U0010ffff]*')
REST = re.compile(r'(?:/file)?(?:\?[^\s<>"\'`()\[\]#]*)?(?:#[^\s<>"\'`()\[\]]*)?')
PAGE = re.compile(r'[?#&]page=([1-9][0-9]{0,3})(?![0-9])')
PAGE_LIMIT = 5000
# Bounds for hostile text (a hundred thousand unclosed brackets): what lies beyond them is not rewritten here, and
# `_check` or `_refuse_linked` then refuses the text.
LABEL_LIMIT, TARGET_LIMIT, NEAR = 999, 5000, 600
STOP = set(' \t\r\n<>"\'`()[]')
NO_PAGE = '첨부'
PUNCTUATION = r'!"#$%&\'()*+,\-./:;<=>?@\[\\\]^_`{|}~'
ESCAPE = re.compile(r'\\([' + PUNCTUATION + r'])')
ENCODED = re.compile(r'%[2-7][0-9A-Fa-f]')
BLANK_LINE = re.compile(r'\n[ \t>]*\n')
DEFINITION = re.compile(
    r'^(?P<prefix>[ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*)\[(?P<label>(?:\\[\[\]\\]|\\(?![\[\]\\])|[^\[\]\\]){1,999})\]:[ \t]*\n?[ \t>]*'
    r'(?P<target><(?:\\.|[^<>\n\\])*>|[^\s<]\S*)'
    r'(?P<title>[ \t]*(?:\n[ \t>]*)?(?:"(?:\\.|[^"\\]){0,999}"|\'(?:\\.|[^\'\\]){0,999}\'|\((?:\\.|[^()\\]){0,999}\)))?[ \t]*$', re.MULTILINE)


UNRESOLVED = 'attachment_reference_unresolved'
WITHHELD = '첨부 참조를 확인할 수 없어 표시하지 않습니다.'
# The parser needs seconds for tens of thousands of open brackets; no real text has them.
NESTING, BRACKETS = 60, 20_000


class Unresolved(Exception):
    """The text has an attachment reference whose public form is not certain."""


def loosened(text):
    """Text as a browser reads a link target: entities, backslash escapes and percent-encoded ASCII resolved."""
    if '&' in text or '\\' in text:
        text = ESCAPE.sub(r'\1', unescape(text))
    return ENCODED.sub(lambda match: chr(int(match[0][1:], 16)), text) if '%' in text else text


def is_address(text):
    """For Markdown and for link targets."""
    return CORE.search(loosened(text)) is not None


def is_plain_address(text):
    """For text shown as it is: titles, tags and post blocks. PostgreSQL applies the same rule."""
    return CORE.search(text) is not None


def page_text(address):
    found = PAGE.search(address)
    return 'p.' + found[1] if found and int(found[1]) <= PAGE_LIMIT else NO_PAGE


def references(text):
    """(attachment id, page or None) of the attachment: addresses in private text, in order, without repeats."""
    found = {}
    for match in SCHEME.finditer(loosened(text)):
        page = PAGE.search(match[2] or '')
        found[match[1].lower(), int(page[1]) if page and int(page[1]) <= PAGE_LIMIT else None] = None
    return list(found)


def _refuse_linked(text, start):
    """An address inside link syntax that the passes before did not understand: the label may still stand there."""
    begin = max(0, start - NEAR)
    before = text[begin:start].removesuffix('<').rstrip(' \t\r\n>')
    if (before + text[start]).endswith(('](', ']:')) or before.endswith(('](', ']:')) or (begin and not before):
        raise Unresolved()


def _bare(text):
    """Replace addresses that are no part of a link: the whole address, its origin, query and page included."""
    result, position = [], 0
    for match in CORE.finditer(text):
        if match.start() < position:
            continue
        start, end = match.start(), match.end()
        while start > position and text[start - 1] not in STOP:
            start -= 1
        end = (QUERY_REST if QUERY.match(match[0]) else REST).match(text, end).end()
        while text[end - 1] in '.,;:!?':  # Punctuation of the sentence, as the web client reads it.
            end -= 1
        address = text[match.start():end]
        _refuse_linked(text, start)
        if start > position and text[start - 1] == '<' and text[end:end + 1] == '>':
            start, end = start - 1, end + 1
        result += [text[position:start], page_text(address)]
        position = end
    return ''.join(result) + text[position:] if result else text


def _anchors(text):
    """HTML anchors, by hand so that many unclosed tags stay linear."""
    result, position, lowered = [], 0, text.lower()
    start = lowered.find('<a')
    while start >= 0:
        opened = text.find('>', start, start + TARGET_LIMIT)
        tag = loosened(text[start:opened]) if opened >= 0 and lowered[start + 2:start + 3].isspace() else ''
        if CORE.search(tag):
            closed = lowered.find('</a', opened)
            end = text.find('>', closed) if closed >= 0 else -1
            result += [text[position:start], page_text(tag)]
            position = end + 1 if end >= 0 else opened + 1
            start = lowered.find('<a', position)
        else:
            start = lowered.find('<a', start + 2)
    return ''.join(result) + text[position:] if result else text


def _label(text):
    """Label comparison of CommonMark: escapes stay as they are, white space (and a quote mark after a line break) collapses."""
    return re.sub(r'(?:\n[ \t>]*|[ \t\r])+', ' ', text).strip(' ').lower().upper()


def _bracket(text, start, end):
    """Position of the first unescaped closing bracket, or -1."""
    while start < end:
        if text[start:start + 1] == ']':
            return start
        start += 2 if text[start:start + 1] == '\\' else 1
    return -1


def _target(text, position):
    """(link target, position after the closing parenthesis) of `(target "title")` at position, or None."""
    size = min(len(text), position + TARGET_LIMIT)
    position += 1
    while position < size and text[position] in ' \t\r\n':
        position += 1
    start = position
    if text[position:position + 1] == '<':
        position = text.find('>', position, size)
        if position < 0:
            return None
        target, position = text[start + 1:position], position + 1
    else:
        depth = 0
        while position < size and text[position] not in ' \t\r\n':
            character = text[position]
            if character == '\\':
                position += 1
            elif character == '(':
                depth += 1
            elif character == ')':
                if depth == 0:
                    break
                depth -= 1
            position += 1
        target = text[start:position]
    while position < size and text[position] in ' \t\r\n':
        position += 1
    if text[position:position + 1] in ('"', "'", '('):
        quote = ')' if text[position] == '(' else text[position]
        position += 1
        while position < size and text[position] != quote:
            position += 2 if text[position] == '\\' else 1
        position += 1
        while position < size and text[position] in ' \t\r\n':
            position += 1
    return (target, position + 1) if text[position:position + 1] == ')' else None


def _links(text, labels, code):
    """Replace links and images whose target, or whose definition, is an attachment. With `code`, code spans and
    fences bind first and their content is handled by itself."""
    spans, opened, position, size = [], [], 0, len(text)
    while position < size:
        character = text[position]
        if character == '\\':
            position += 2
            continue
        if character == '`' and code:
            end = position
            while text[end:end + 1] == '`':
                end += 1
            fence = text[position:end]
            closed = _closing(text, fence, end)
            if closed >= 0:
                inner = text[end:closed]
                cleaned = _links(inner, {}, False)
                if cleaned != inner:
                    spans.append((end, closed, cleaned))
                position = closed + len(fence)
            else:
                position = end
            continue
        if character == '[':
            opened.append(position)
        elif character == ']' and opened:
            start, inner_end, end, address = opened.pop(), position, position + 1, None
            following = text[end:end + 1]
            if following == '(':
                found = _target(text, end) if is_address(text[end:end + NEAR]) else None
                if found and is_address(found[0]):
                    address, end = loosened(found[0]), found[1]
            if address is None and labels:
                key = _label(text[start + 1:inner_end]) if inner_end - start <= LABEL_LIMIT + 1 else None
                if following == '[':
                    second = _bracket(text, end + 1, min(len(text), end + LABEL_LIMIT + 2))
                    if second >= 0:
                        given = _label(text[end + 1:second])
                        if (given or key) in labels:
                            address, end = labels[given or key], second + 1
                elif key in labels and not (following == '(' and _target(text, end)):
                    if text[max(0, start - 2):start].removesuffix('!').endswith(']'):
                        raise Unresolved()  # Somebody's [name][r] that code or nesting broke apart.
                    address = labels[key]
            if address is not None and not BLANK_LINE.search(text, start, inner_end):
                if start and text[start - 1] == '!':
                    start -= 1
                while spans and spans[-1][0] >= start:
                    spans.pop()
                spans.append((start, end, page_text(address)))
                position = end
                continue
        position += 1
    result, position = [], 0
    for start, end, value in spans:
        result += [text[position:start], value]
        position = end
    return ''.join(result) + text[position:] if spans else text


def _closing(text, fence, position):
    """Start of the next backtick run of exactly this length, or -1."""
    while True:
        position = text.find(fence, position)
        if position < 0:
            return -1
        end = position + len(fence)
        if text[end:end + 1] != '`' and text[position - 1] != '`':
            return position
        while text[end:end + 1] == '`':
            end += 1
        position = end


def _definitions(text):
    """Remove attachment link definitions, titles included, and return what their labels stood for."""
    labels, seen = {}, set()

    def replace(match):
        label, target = _label(match['label']), match['target']
        address = loosened(target[1:-1] if target.startswith('<') else target)
        attached = CORE.search(address) is not None
        if label not in seen and attached:  # The first definition of a label wins.
            labels[label] = address
        seen.add(label)
        return match['prefix'].rstrip() if attached else match[0]
    return DEFINITION.sub(replace, text), labels


READER = MarkdownIt('commonmark', {'html': True, 'maxNesting': NESTING}).enable(['table', 'strikethrough'])
# Replacing a link by letters may complete emphasis next to it (`**[..](..)**입니다`): formatting marks do not count.
UNSEEN = re.compile(r'[\s*_~]+')
OPENED, CLOSED = re.compile(r'<a\s', re.IGNORECASE), re.compile(r'</a\b', re.IGNORECASE)


def _segment(text):
    """Text that is no Markdown (any more): code, HTML, a run of a post, a title."""
    return _bare(_links(_anchors(text), {}, False)) if CORE.search(text) else text


def _read(text):
    """(visible text, link definitions) of Markdown, with every link to an attachment as its page."""
    environment, parts = {}, []

    def walk(tokens):
        position = 0
        while position < len(tokens):
            token = tokens[position]
            position += 1
            if token.level >= NESTING - 1:  # The parser drops what is nested deeper.
                raise Unresolved()
            opened = token.type == 'html_inline' and OPENED.match(token.content) and is_address(token.content)
            target = token.content if opened else token.attrGet('href' if token.type == 'link_open' else 'src') or ''
            if (opened or token.type in ('link_open', 'image')) and is_address(target):
                parts.append(page_text(loosened(target)))
                if token.type != 'image':
                    end = next((index for index in range(position, len(tokens)) if (
                        CLOSED.match(tokens[index].content) if opened else tokens[index].type == 'link_close')), None)
                    position = position if end is None else end + 1
            elif token.type in ('inline', 'image'):
                walk(token.children or [])
            else:
                parts.extend((_segment(token.info), _segment(token.content)))
    walk(READER.parse(text, environment))
    definitions = [(label, found['href'], found.get('title')) for label, found in environment.get('references', {}).items()]
    definitions += [(found['label'], found['href'], found.get('title')) for found in environment.get('duplicate_refs', [])]
    return UNSEEN.sub('', ''.join(parts)), sorted((entry for entry in definitions if not is_address(entry[1])), key=repr)


BRACKETED = re.compile(r'\[((?:\\[\[\]\\]|\\(?![\[\]\\])|[^\[\]\\]){1,999})\]')


def _check(source, result, labels):
    if is_address(result) or _read(source) != _read(result):
        raise Unresolved()
    # `[name][r]` in code is no link, but it still is that reference to a person who reads the source.
    if labels and any(_label(match[1]) in labels for match in BRACKETED.finditer(result)):
        raise Unresolved()


def resolve_markdown(text):
    """Markdown without any attachment reference, or Unresolved. Text without one returns as it is."""
    if not isinstance(text, str) or not is_address(text):
        return text
    if text.count('[') > BRACKETS:
        raise Unresolved()
    source = text.replace('\r\n', '\n').replace('\r', '\n')
    result, labels = _definitions(source)
    result = _bare(_links(_anchors(result), labels, True))
    if is_address(result):  # An address written with entities or escapes outside a link.
        def plain(token):
            if not is_address(token[0]):
                return token[0]
            _refuse_linked(token.string, token.start())
            return _bare(loosened(token[0]))
        result = re.sub(r'\S+', plain, result)
    _check(source, result, labels)
    return result if result.strip() else NO_PAGE


def resolve_line(text):
    """The same for text that is shown as it is: titles and post text. Its definitions are always Unresolved, because
    the links that use them may stand in another block."""
    if not isinstance(text, str) or not is_plain_address(text):
        return text
    result = _segment(text)
    if is_plain_address(result):
        raise Unresolved()
    return result if result.strip() else NO_PAGE


def _shown(resolve, text):
    try:
        return resolve(text)
    except Unresolved:
        return WITHHELD


def public_markdown(text):
    return _shown(resolve_markdown, text)


def public_line(text):
    return _shown(resolve_line, text)


def public_source(url):
    """A stored source address that is an attachment is withheld; the web client accepts an empty one."""
    return '' if isinstance(url, str) and is_address(url) else url


# Post block documents ----------------------------------------------------------

def _runs(runs):
    if any(run.get('link') and is_address(run['link']) for run in runs):
        kept, previous = [], None
        for run in runs:
            link = run.get('link')
            if link and is_address(link):
                if link != previous:
                    kept.append({'text': page_text(loosened(link)), 'marks': []})
            else:
                kept.append(run)
            previous = link
        runs = kept
    # The reader sees one text: an address split by formatting is still an address.
    joined = ''.join(run['text'] for run in runs)
    cleaned = resolve_line(joined)
    if cleaned == joined:
        return runs
    separate = [{**run, 'text': public_line(run['text'])} for run in runs]
    if ''.join(run['text'] for run in separate) == cleaned:
        return separate
    return [{'text': cleaned, 'marks': []}]


def resolve_blocks(document):
    from .post_blocks import CHILDREN

    def walk(node):
        result = dict(node)
        for key in ('runs', 'caption'):
            if key in result:
                result[key] = _runs(result[key])
        for key in ('text', 'alt'):
            if isinstance(result.get(key), str):
                result[key] = resolve_line(result[key])
        for key in CHILDREN:
            if key in result:
                result[key] = [walk(child) for child in result[key]]
        return result
    result = {**document, 'blocks': [walk(node) for node in document['blocks']]}
    if is_plain_address(json.dumps(result, ensure_ascii=False)):  # Any other field of a block.
        raise Unresolved()
    return result


def withheld_blocks(document):
    return {**document, 'blocks': [{'id': str(uuid5(NAMESPACE_URL, WITHHELD)), 'type': 'paragraph',
                                    'runs': [{'text': WITHHELD, 'marks': []}]}]}


def public_tags(tags):
    return [tag for tag in tags if not is_plain_address(tag)]


def refuse(kind, identity):
    """Publishing stops here; `item` is where the owner can correct the text."""
    from .research import fail
    fail('validation_error', 'An attachment reference in this text could not be removed for the public', 422,
         {'reason': UNRESOLVED, 'item': {'type': kind, 'id': identity}})


def _cleaned(value, fields, item=None):
    """`value` with its text fields resolved. With `item` an unresolved one refuses; without, it is withheld."""
    result = dict(value)
    for key, resolve in fields.items():
        if key in result:
            try:
                result[key] = resolve(result[key])
            except Unresolved:
                if item is not None:
                    refuse(*item)
                result[key] = withheld_blocks(result[key]) if resolve is resolve_blocks else WITHHELD
    return result


def _item(kind, value, publishing, key='id'):
    return (kind, value[key]) if publishing else None


def public_post(value, publishing=False):
    """A post preview, release snapshot or list value. Projections are made again from the cleaned blocks.
    `publishing` refuses what a public read would withhold."""
    from .post_blocks import format_summary, markdown_projection, text_projection
    result = _cleaned(value, {'title': resolve_line, 'description': resolve_line, 'content': resolve_blocks},
                      _item('post', value, publishing, 'postId'))
    if 'tags' in result:
        result['tags'] = public_tags(result['tags'])
    for key, kind in (('documents', 'document'), ('materials', 'material')):
        if key in result:
            result[key] = [_cleaned(entry, {'title': resolve_line, 'sourceUrl': public_source}, _item(kind, entry, publishing))
                           for entry in result[key]]
    if 'content' in result and result['content'] != value['content']:
        result['textProjection'] = text_projection(result['content'])
        if 'markdownProjection' in result:
            from .post_images import base_path
            result['markdownProjection'] = markdown_projection(result['content'], base_path())
            result['formatSummary'] = format_summary(result['content'])
    return result


# Research documents ------------------------------------------------------------

RESEARCH = {'title': resolve_line, 'content': resolve_markdown, 'sourceUrl': public_source}


def public_material(value, publishing=False):
    return _cleaned(value, RESEARCH, _item('material', value, publishing))


def public_document(value, publishing=False):
    result = _cleaned(value, RESEARCH, _item('document', value, publishing, 'documentId'))
    if 'materials' in result:
        result['materials'] = [public_material(material, publishing) for material in result['materials']]
    return result
