"""Comment positions in a post-blocks document (#137): anchors, quotes and where an anchor is now.

Pure functions over canonical documents. Offsets are Unicode code points. A piece is a node that
holds its own text: paragraph, heading, code, or an image/embed with a caption; containers never are.

An anchor keeps what later versions need (selected pieces, nearby text, whether that was unique), so
locator() reads only the current document. It never guesses: a position is `same` only when the
selected text is found at exactly one place, by block id or by the stored text. Contract:
agent-worktree-comm/api-contracts/issue137-post-comments-v1.md.
"""
from .post_blocks import digest, nodes
from .research import fail

QUOTE_LIMIT = 5000
PIECE_LIMIT = 200
CONTEXT = 32
# A match by the quote alone must share this much text (quote + touching context), so a very short
# selection is not matched by chance: inside the comment's own block / anywhere in the document.
BLOCK_EVIDENCE, DOCUMENT_EVIDENCE = 4, 12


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


def matches(found, parts, before=None, after=None):
    """Up to two places where the selected parts occur: [(first index, start offset, last index, end offset)].

    With before/after the text around the selection inside its first and last block must be equal too.
    `found` and `parts` hold no empty text.
    """
    result, size, context = [], len(parts), before is not None
    if size > 1:
        for i in range(len(found) - size + 1):
            head, tail = found[i][1], found[i + size - 1][1]
            if (not head.endswith(parts[0]) or not tail.startswith(parts[-1])
                    or any(found[i + k][1] != parts[k] for k in range(1, size - 1))): continue
            start = len(head) - len(parts[0])
            if context and (head[max(0, start - CONTEXT):start] != before
                            or tail[len(parts[-1]):len(parts[-1]) + CONTEXT] != after): continue
            result.append((i, start, i + size - 1, len(parts[-1])))
            if len(result) == 2: break
        return result
    quote = parts[0]
    needle = before + quote + after if context else quote
    for i, (_, text) in enumerate(found):
        if context and len(before) < CONTEXT:  # The block starts right before `before`.
            places = [0] if text.startswith(needle) else []
        elif context and len(after) < CONTEXT:  # The block ends right after `after`.
            places = [len(text) - len(needle)] if text.endswith(needle) else []
        else:
            places, place = [], text.find(needle)
            while place >= 0 and len(places) < 2:
                places.append(place); place = text.find(needle, place + 1)
        for place in places:
            if context and len(after) < CONTEXT and place + len(needle) != len(text): continue
            start = place + (len(before) if context else 0)
            result.append((i, start, i, start + len(quote)))
            if len(result) == 2: return result
    return result


def filled(found):
    return [piece for piece in found if piece[1]]


def unique(found, parts, before, after):
    """[context and quote, quote alone] occur exactly once."""
    return [len(matches(found, parts, before, after)) == 1, len(matches(found, parts)) == 1]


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
    texts = dict(found)
    first, last = texts[start['blockId']], texts[end['blockId']]
    before = first[max(0, start['offset'] - CONTEXT):start['offset']]
    after = last[end['offset']:end['offset'] + CONTEXT]
    parts = [text for _, text in segments if text]
    anchor.update(before=before, after=after, blockDigest=digest(first) if len(segments) == 1 else None,
                  uniqueInBlock=unique([(start['blockId'], first)], parts, before, after) if len(segments) == 1 else None,
                  uniqueInDocument=unique(filled(found), parts, before, after))
    return anchor


def shared(anchor, head, start, tail, end):
    """Length of the text touching the quote that is unchanged on both sides."""
    total, before, after = 0, anchor['before'], anchor['after']
    while total < min(len(before), start) and before[-1 - total] == head[start - 1 - total]: total += 1
    count = 0
    while count < min(len(after), len(tail) - end) and after[count] == tail[end + count]: count += 1
    return total + count


def choose(found, anchor, parts, once, evidence):
    """The single certain place of the selected parts, or None."""
    before, after = anchor['before'], anchor['after']
    size = sum(map(len, parts))
    if once[0]:
        same = matches(found, parts, before, after)
        # Both contexts reach the block's edges = the whole block text is equal, however short it is.
        if len(same) == 1 and (max(len(before), len(after)) < CONTEXT or size + len(before) + len(after) >= evidence): return same[0]
    if once[1]:
        same = matches(found, parts)
        if len(same) == 1:
            first, start, last, end = same[0]
            if size + shared(anchor, found[first][1], start, found[last][1], end) >= evidence: return same[0]
    return None


def by_block(found, anchor, parts):
    """The place inside the comment's own blocks, when all of them are still there in one run."""
    identities = [identity for identity, text in anchor['segments'] if text]
    index = {identity: position for position, (identity, _) in enumerate(found)}
    if any(identity not in index for identity in identities): return None
    first = index[identities[0]]
    if len(identities) == 1:
        text = found[first][1]
        if anchor['blockDigest'] is not None and digest(text) == anchor['blockDigest']:
            return first, anchor['start']['offset'], first, anchor['end']['offset']
        place = choose([found[first]], anchor, parts, anchor['uniqueInBlock'] or [False, False], BLOCK_EVIDENCE)
        return place and (first, place[1], first, place[3])
    run = found[first:first + len(identities)]
    if [identity for identity, _ in run] != identities: return None
    same = matches(run, parts)
    return (first, same[0][1], first + len(run) - 1, same[0][3]) if same else None


def locator(document):
    """anchor -> {'state', 'start', 'end', 'blockIds'} in `document` (the post's latest version), walked once."""
    every = pieces(document)
    found, ids, present = filled(every), [identity for identity, _ in every], {node['id'] for node in nodes(document)}
    return lambda anchor: position(anchor, found, ids, present)


def position(anchor, found, ids, present):
    parts = [text for _, text in anchor['segments'] if text]
    place = by_block(found, anchor, parts) or choose(found, anchor, parts, anchor['uniqueInDocument'], DOCUMENT_EVIDENCE)
    if place:
        first, start, last, end = place
        opening, closing = found[first][0], found[last][0]
        return {'state': 'same', 'start': {'blockId': opening, 'offset': start}, 'end': {'blockId': closing, 'offset': end},
                'blockIds': ids[ids.index(opening):ids.index(closing) + 1]}
    left = [identity for identity, _ in anchor['segments'] if identity in present]
    return {'state': 'changed' if left else 'missing', 'start': None, 'end': None, 'blockIds': left}
