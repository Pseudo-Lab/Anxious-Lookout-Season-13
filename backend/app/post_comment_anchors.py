"""Comment positions in a post-blocks document (#137): anchors, quotes and where an anchor is now.

Pure functions over canonical documents. Offsets are Unicode code points. A piece is a node that
holds its own text: paragraph, heading, code, or an image/embed with a caption; containers never are.

An anchor keeps what later versions need, so locator() reads only the current document. A wrong `same`
is worse than a needless `changed` or `missing`: agents edit a `same` place without looking further.
The quote alone, however long, is therefore never evidence of its place; see find(). Contract:
agent-worktree-comm/api-contracts/issue137-post-comments-v1.md.
"""
from .post_blocks import digest, nodes
from .research import fail

QUOTE_LIMIT = 5000
PIECE_LIMIT = 200
CONTEXT = 32


def piece_text(node):
    kind = node.get('type')
    if kind in ('paragraph', 'heading'): return ''.join(run['text'] for run in node['runs'])
    if kind == 'code': return node['text']
    if kind in ('image', 'embed') and node['caption']: return ''.join(run['text'] for run in node['caption'])
    return None


def pieces(document):
    """[(node id, text)] in document order."""
    return [(node['id'], text) for node in nodes(document) if (text := piece_text(node)) is not None]


def refuse(reason, message, code='validation_error', **details):
    fail(code, message, 422, {'reason': reason, **details})


def selection(found, start, end):
    """[(id, selected text)] of a range, or None when the range is not in the document."""
    index = {identity: position for position, (identity, _) in enumerate(found)}
    first, last = index.get(start['blockId']), index.get(end['blockId'])
    if first is None or last is None or first > last: return None
    if not 0 <= start['offset'] < len(found[first][1]) or not 0 < end['offset'] <= len(found[last][1]): return None
    if first == last and start['offset'] >= end['offset']: return None
    return [(identity, text[start['offset'] if position == first else 0:end['offset'] if position == last else None])
            for position, (identity, text) in enumerate(found[first:last + 1], first)]


def quote_of(anchor):
    return '\n'.join(text for _, text in anchor['segments'])


def filled(found):
    return [piece for piece in found if piece[1]]


def joined(found):
    return '\n'.join(text for _, text in found)


def once(text, *contexts):
    """Every full-length context occurs exactly once. A shorter one ends at the edge of the text, which find() compares."""
    return all(len(context) < CONTEXT or (place := text.find(context)) >= 0 and text.find(context, place + 1) < 0 for context in contexts)


def evidence(text, start, end):
    """What find() needs to recognize text[start:end] in a later version of `text`."""
    before, after = text[max(0, start - CONTEXT):start], text[end:end + CONTEXT]
    return {'digest': digest(text), 'start': start, 'before': before, 'after': after, 'once': once(text, before, after),
            'head': digest(text[:end]), 'tail': digest(text[start:])}


def find(text, fingerprint, stored, quote):
    """Offset of the quote in `text`, or None unless it is certainly the same place.

    Certain: the whole text is unchanged. Or all of: the nearby text on both sides is unchanged (up to
    CONTEXT characters or the edge of the text), it was and is the only such text, and everything
    before or everything after the quote is unchanged too. Swapped values or names, and a quote that
    was removed here and written elsewhere, fail at least one of these.
    """
    if fingerprint == stored['digest']: return stored['start']
    before, after = stored['before'], stored['after']
    if not stored['once'] or not once(text, before, after): return None
    start = text.index(before) + CONTEXT if len(before) == CONTEXT else len(before)
    end = start + len(quote)
    if (text[max(0, start - CONTEXT):start], text[start:end], text[end:end + CONTEXT]) != (before, quote, after): return None
    return start if digest(text[:end]) == stored['head'] or digest(text[start:]) == stored['tail'] else None


def place(found, parts, start):
    """(first index, start offset, last index, end offset) of the parts at offset `start` of joined(found)."""
    for first, (_, text) in enumerate(found):
        if start < len(text): break
        start -= len(text) + 1
        if start < 0: return None
    else: return None
    cut = [text for _, text in found[first:first + len(parts)]]
    end = len(parts[-1]) + (start if len(parts) == 1 else 0)
    cut[-1] = cut[-1][:end]; cut[0] = cut[0][start:]
    return (first, start, first + len(parts) - 1, end) if cut == parts else None


def build(document, start, end, quote):
    """Validate a new comment's range against its version and return the anchor to store."""
    if len(quote) > QUOTE_LIMIT:
        refuse('quote_too_long', 'The selected text is too long', 'content_limit_exceeded', limit=QUOTE_LIMIT)
    found = pieces(document)
    segments = selection(found, start, end)
    if segments is None: refuse('anchor_not_found', 'The position is not in this version')
    if len(segments) > PIECE_LIMIT:
        refuse('too_many_blocks', 'The selection covers too many blocks', 'content_limit_exceeded', limit=PIECE_LIMIT)
    anchor = {'start': start, 'end': end, 'segments': [list(segment) for segment in segments]}
    if quote_of(anchor) != quote: refuse('quote_mismatch', 'The quote does not match the position')
    if not quote.strip(): refuse('quote_blank', 'Select text to comment on')
    selected = {identity for identity, text in segments if text}
    size = len('\n'.join(text for _, text in segments if text))
    for name, scope in (('blocks', [piece for piece in found if piece[0] in selected]), ('document', filled(found))):
        first = [identity for identity, _ in scope].index(start['blockId'])
        offset = len(joined(scope[:first])) + (first > 0) + start['offset']
        anchor[name] = evidence(joined(scope), offset, offset + size)
    return anchor


def locator(document):
    """anchor -> {'state', 'start', 'end', 'blockIds'} in `document` (the post's latest version), walked once.

    blockIds holds blocks with text only, so never more than the selection's own PIECE_LIMIT."""
    found, present = filled(pieces(document)), {node['id'] for node in nodes(document)}
    index, whole = {identity: position for position, (identity, _) in enumerate(found)}, joined(found)
    fingerprint = digest(whole)

    def locate(anchor):
        parts, own = [text for _, text in anchor['segments'] if text], [identity for identity, text in anchor['segments'] if text]
        left = [identity for identity in own if identity in present]
        if left:  # The comment's own blocks decide; the same text in another block is another place.
            first = index.get(own[0], len(found))
            scope = found[first:first + len(own)]
            text = joined(scope)
            start = find(text, digest(text), anchor['blocks'], '\n'.join(parts)) if [identity for identity, _ in scope] == own else None
        else:  # Every id is new (a markdown save): compare the text of the whole document.
            scope, start = found, find(whole, fingerprint, anchor['document'], '\n'.join(parts))
        spot = None if start is None else place(scope, parts, start)
        if spot is None:
            return {'state': 'changed' if left else 'missing', 'start': None, 'end': None, 'blockIds': left}
        opening, closing = scope[spot[0]][0], scope[spot[2]][0]
        return {'state': 'same', 'start': {'blockId': opening, 'offset': spot[1]}, 'end': {'blockId': closing, 'offset': spot[3]},
                'blockIds': [identity for identity, _ in scope[spot[0]:spot[2] + 1]]}
    return locate
