"""References to an attachment page inside text (#106): finding them, and removing them from everything public.

Private text keeps `[p.12](attachment:<id>#page=12)`. A public document, material or post shows `p.12` instead of
the whole reference, label included: a label may carry the file name. No lookup is made, so an owned, deleted,
unknown or foreign id all give the same result. Every form counts: links, reference links with their definitions,
autolinks, images, HTML anchors, this service's own attachment addresses on any origin, and the bare address in
text or code. Publishing and every public read use the same functions, so old snapshots come out clean too.
"""
from html import unescape
import re

UUID = r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
# Also run by PostgreSQL (~*) to find public text that needs the Python functions below.
ADDRESS = r'(?:attachment:(?://)?|/api/research/(?:agent/v1/)?attachments/)' + UUID
CORE = re.compile(ADDRESS, re.IGNORECASE)
SCHEME = re.compile(r'attachment:(?://)?(' + UUID + r')([?#][^\s<>"\'`()\[\]]*)?', re.IGNORECASE)
REST = re.compile(r'(?:/file)?(?:\?[^\s<>"\'`()\[\]#]*)?(?:#[^\s<>"\'`()\[\]]*)?')
PAGE = re.compile(r'[?#&]page=([1-9][0-9]{0,3})(?![0-9])')
PAGE_LIMIT = 5000
# Bounds for hostile text (a hundred thousand unclosed brackets): a label, title or address beyond them is not a
# link to the web client's parser either, or is caught as a bare address.
LABEL_LIMIT, TARGET_LIMIT, NEAR = 999, 5000, 600
STOP = set(' \t\r\n<>"\'`()[]')
NO_PAGE = '첨부'
PUNCTUATION = r'!"#$%&\'()*+,\-./:;<=>?@\[\\\]^_`{|}~'
ESCAPE = re.compile(r'\\([' + PUNCTUATION + r'])')
BLANK_LINE = re.compile(r'\n[ \t>]*\n')
DEFINITION = re.compile(
    r'^(?P<prefix>[ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*)\[(?P<label>(?:\\.|[^\[\]\\]){1,999})\]:[ \t]*\n?[ \t>]*'
    r'(?P<target><[^<>\n]*>|[^\s<]\S*)'
    r'(?P<title>[ \t]*(?:\n[ \t>]*)?(?:"(?:\\.|[^"\\]){0,999}"|\'(?:\\.|[^\'\\]){0,999}\'|\((?:\\.|[^()\\]){0,999}\)))?[ \t]*$', re.MULTILINE)


def loosened(text):
    """Text as Markdown reads a link target: entities and backslash escapes resolved."""
    return ESCAPE.sub(r'\1', unescape(text)) if '&' in text or '\\' in text else text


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


def _bare(text):
    """Replace addresses that are no part of a link: the whole address, its origin, query and page included."""
    result, position = [], 0
    for match in CORE.finditer(text):
        if match.start() < position:
            continue
        start, end = match.start(), match.end()
        while start > position and text[start - 1] not in STOP:
            start -= 1
        end = REST.match(text, end).end()
        while text[end - 1] in '.,;:!?':  # Punctuation of the sentence, as the web client reads it.
            end -= 1
        address = text[match.start():end]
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
    return ' '.join(text.split()).casefold()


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
    fences bind first and their content is handled by itself; the pass without it catches unbalanced backticks."""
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
                cleaned = _links(inner, labels, False)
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
                    second = text.find(']', end, end + LABEL_LIMIT + 2)
                    if second >= 0:
                        given = _label(text[end + 1:second])
                        if (given or key) in labels:
                            address, end = labels[given or key], second + 1
                elif following != '(' and key in labels:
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


def public_markdown(text, *, definitions=True):
    """Markdown (or a one-line plain value) without any attachment reference. Unchanged text returns as it is."""
    if not isinstance(text, str) or not is_address(text):
        return text
    labels = {}
    result = text
    if definitions:
        result, labels = _definitions(result)
    result = _anchors(result)
    for code in (True, False):
        result = _links(result, labels, code)
    result = _bare(result)
    if is_address(result):  # An address written with entities or escapes outside a link.
        result = re.sub(r'\S+', lambda token: _bare(loosened(token[0])) if is_address(token[0]) else token[0], result)
    return result if result.strip() else NO_PAGE


def public_line(text):
    return public_markdown(text, definitions=False) if isinstance(text, str) and is_plain_address(text) else text


def public_source(url):
    """A stored source address that is an attachment is withheld; the web client accepts an empty one."""
    return '' if isinstance(url, str) and is_plain_address(url) else url


# Post block documents ----------------------------------------------------------

def _public_runs(runs):
    if any(run.get('link') and is_plain_address(run['link']) for run in runs):
        kept, previous = [], None
        for run in runs:
            link = run.get('link')
            if link and is_plain_address(link):
                if link != previous:
                    kept.append({'text': page_text(link), 'marks': []})
            else:
                kept.append(run)
            previous = link
        runs = kept
    # The reader sees one text: an address split by formatting is still an address.
    joined = ''.join(run['text'] for run in runs)
    cleaned = public_line(joined)
    if cleaned == joined:
        return runs
    separate = [{**run, 'text': public_line(run['text'])} for run in runs]
    if ''.join(run['text'] for run in separate) == cleaned:
        return separate
    return [{'text': cleaned, 'marks': []}]


def public_blocks(document):
    from .post_blocks import CHILDREN

    def walk(node):
        result = dict(node)
        for key in ('runs', 'caption'):
            if key in result:
                result[key] = _public_runs(result[key])
        for key in ('text', 'alt'):
            if isinstance(result.get(key), str):
                result[key] = public_line(result[key])
        for key in CHILDREN:
            if key in result:
                result[key] = [walk(child) for child in result[key]]
        return result
    return {**document, 'blocks': [walk(node) for node in document['blocks']]}


def public_tags(tags):
    return [tag for tag in tags if not is_plain_address(tag)]


def public_post(value):
    """A post preview, release snapshot or list value. Projections are made again from the cleaned blocks."""
    from .post_blocks import format_summary, markdown_projection, text_projection
    result = dict(value)
    for key in ('title', 'description'):
        if key in result:
            result[key] = public_line(result[key])
    if 'tags' in result:
        result['tags'] = public_tags(result['tags'])
    for key in ('documents', 'materials'):
        if key in result:
            result[key] = [{**item, **({'title': public_line(item['title'])} if 'title' in item else {}),
                            **({'sourceUrl': public_source(item['sourceUrl'])} if 'sourceUrl' in item else {})}
                           for item in result[key]]
    if 'content' in result:
        content = public_blocks(result['content'])
        if content != result['content']:
            result['content'] = content
            result['textProjection'] = text_projection(content)
            if 'markdownProjection' in result:
                from .post_images import base_path
                result['markdownProjection'] = markdown_projection(content, base_path())
                result['formatSummary'] = format_summary(content)
    return result


# Research documents ------------------------------------------------------------

def public_material(value):
    clean = {'title': public_line, 'content': public_markdown, 'sourceUrl': public_source}
    return {**value, **{key: clean[key](value[key]) for key in clean if key in value}}


def public_document(value):
    result = {**value, 'title': public_line(value['title'])}
    if 'content' in result:
        result['content'] = public_markdown(result['content'])
    if 'materials' in result:
        result['materials'] = [public_material(material) for material in result['materials']]
    return result
