"""Canonical post blocks, bounded semantic validation and deterministic text/diffs."""
from bisect import bisect_left
from collections import Counter, defaultdict
from copy import deepcopy
import hashlib
import json
from math import gcd
import re
from urllib.parse import urlsplit
from pydantic import ValidationError
from .post_block_contract import Document
from .research import ResearchError, fail

ORDER = ['bold', 'italic', 'underline', 'strike', 'code', 'color', 'fontSize']
CHILDREN = ('blocks', 'items', 'rows', 'cells', 'columns')
CONTROL = re.compile(r'[\x00-\x09\x0b-\x1f\x7f-\x9f]')


def pointer(parts):
    return ''.join('/' + str(part).replace('~', '~0').replace('/', '~1') for part in parts)


def invalid(path, code='invalid_block_document', status=422):
    fail(code, 'Invalid block document', status, {'path': pointer(path), 'code': code})


def encoded(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')


def digest(value): return hashlib.sha256(encoded(value)).hexdigest()


def safe_link(value):
    if not value or re.search(r'[\s\x00-\x1f\x7f-\x9f\\]', value): return False
    if value.startswith('#'): return len(value) > 1
    try:
        url = urlsplit(value)
        if url.username is not None or url.password is not None: return False
        if url.scheme.lower() in ('http', 'https'): return bool(url.hostname)
        return url.scheme.lower() == 'mailto' and bool(url.path) and not url.netloc
    except ValueError: return False


def _shape_path(error, raw, root):
    current, path = raw, list(root)
    for part in error['loc']:
        if isinstance(current, dict) and part in current:
            current = current[part]; path.append(part)
        elif isinstance(current, list) and isinstance(part, int) and part < len(current):
            current = current[part]; path.append(part)
        elif error['type'] == 'missing' and part == error['loc'][-1]: path.append(part)
    if error['type'] in ('union_tag_invalid', 'union_tag_not_found'): path.append('type')
    return path


def canonicalize(raw, root=('content',)):
    # Bound raw nesting and work before JSON encoding or Pydantic recursion.
    pending = [(raw, 0)]; objects = 0
    while pending:
        value, depth = pending.pop(); objects += 1
        if depth > 40 or objects > 100000: invalid(root, 'content_limit_exceeded')
        if isinstance(value, dict): pending.extend((v, depth+1) for v in value.values())
        elif isinstance(value, list): pending.extend((v, depth+1) for v in value)
    try:
        if len(encoded(raw)) > 1048576: invalid(root, 'payload_too_large', 413)
    except (TypeError, ValueError, UnicodeError): invalid(root)
    if isinstance(raw, dict) and type(raw.get('version')) is int and raw['version'] != 1:
        invalid((*root, 'version'), 'unsupported_schema_version')
    try: value = Document.model_validate_json(json.dumps(raw)).model_dump(mode='json', exclude_none=True)
    except ValidationError as exc:
        paths = [(_shape_path(error, raw, root), error['type'] != 'missing') for error in exc.errors(include_input=False, include_context=False)]
        invalid(max(paths, key=lambda item: (len(item[0]), item[0][-1:] == ['type'], item[1]))[0])
    counts = Counter(); identities = set()
    def text(value, path, limit=None, multiline=True):
        value = value.replace('\r\n', '\n')
        if CONTROL.search(value) or (not multiline and '\n' in value): invalid(path)
        if limit is not None and len(value) > limit: invalid(path, 'content_limit_exceeded')
        counts['text'] += len(value)
        if counts['text'] > 200000: invalid(root, 'content_limit_exceeded')
        return value
    def runs(values, path, caption=False):
        result = []; total = 0
        for i, run in enumerate(values):
            rp = (*path, i); counts['runs'] += 1
            if counts['runs'] > 10000: invalid(root, 'content_limit_exceeded')
            run['text'] = text(run['text'], (*rp, 'text')); total += len(run['text'])
            seen = set(); marks = {}
            for j, mark in enumerate(run['marks']):
                kind = next(iter(mark)) if isinstance(mark, dict) else mark
                if kind in seen: invalid((*rp, 'marks', j))
                seen.add(kind)
                marks[kind] = {'color': mark['color'].upper()} if kind == 'color' else mark
            run['marks'] = [marks[k] for k in ORDER if k in marks]
            if 'link' in run and (caption or not safe_link(run['link'])): invalid((*rp, 'link'))
            if result and {k:v for k,v in result[-1].items() if k!='text'} == {k:v for k,v in run.items() if k!='text'}:
                result[-1]['text'] += run['text']
            else: result.append(run)
            if len(result[-1]['text']) > 20000: invalid((*rp, 'text'), 'content_limit_exceeded')
        if caption and total > 2000: invalid(path, 'content_limit_exceeded')
        return result
    def walk(node, path, depth, list_depth=0, cell=False):
        identity = node['id']
        if identity in identities:
            try: invalid((*path, 'id'))
            except ResearchError as error:
                # Internal marker only (not serialized): lets a patch caller tell a real
                # repeated id from other errors whose path also ends in /id (#107).
                error.duplicate_id = identity
                raise
        identities.add(identity)
        if len(identities)>2000: invalid(path, 'content_limit_exceeded')
        kind = node.get('type')
        if kind == 'list': list_depth += 1
        if list_depth > 3 or depth > 8: invalid(path, 'content_limit_exceeded')
        if 'runs' in node: node['runs'] = runs(node['runs'], (*path,'runs'))
        if 'caption' in node: node['caption'] = runs(node['caption'], (*path,'caption'), True)
        if kind == 'code': node['text'] = text(node['text'], (*path,'text'))
        if kind == 'image':
            node['alt'] = text(node['alt'], (*path,'alt'), 1000, False)
            counts['images'] += 1
            if counts['images'] > 100: invalid(path,'content_limit_exceeded')
        if kind == 'list':
            if node['ordered']: node.setdefault('start', 1)
            elif 'start' in node: invalid((*path,'start'))
        if 'background' in node: node['background'] = node['background'].upper()
        if cell and kind == 'paragraph': node.pop('align', None)
        if kind == 'table':
            counts['tables'] += 1
            if counts['tables'] > 20: invalid(path,'content_limit_exceeded')
            width = len(node['rows'][0]['cells'])
            if 'columnWidths' in node:
                weights = node['columnWidths']
                if len(weights) != width: invalid((*path,'columnWidths'))
                divisor = gcd(*weights)
                normalized = [weight // divisor for weight in weights]
                if len(set(normalized)) == 1: node.pop('columnWidths')
                else: node['columnWidths'] = normalized
            for i,row in enumerate(node['rows']):
                if i and row['header']: invalid((*path,'rows',i,'header'))
                if len(row['cells']) != width: invalid((*path,'rows',i,'cells'))
                counts['cells'] += len(row['cells'])
                if counts['cells'] > 1000: invalid(path,'content_limit_exceeded')
        if kind == 'columns':
            counts['columns'] += 1
            if counts['columns'] > 20: invalid(path,'content_limit_exceeded')
        for key in CHILDREN:
            for i,child in enumerate(node.get(key, [])):
                walk(child, (*path,key,i), depth+1, list_depth, cell=(key=='blocks' and 'type' not in node and 'width' not in node and 'align' in node))
    for i,node in enumerate(value['blocks']): walk(node, (*root,'blocks',i), 1)
    if len(image_ids(value)) > 50: invalid(root,'content_limit_exceeded')
    if len(encoded(value)) > 1048576: invalid(root,'payload_too_large',413)
    return value


def nodes(document):
    def walk(node):
        yield node
        for key in CHILDREN:
            for child in node.get(key,[]): yield from walk(child)
    for node in document['blocks']: yield from walk(node)


def without_ids(document):
    """The document's content alone. Node ids are identity, and a Markdown save makes new ones every time (#141)."""
    def walk(node):
        return {key: [walk(child) for child in value] if key in CHILDREN else value
                for key, value in node.items() if key != 'id'}
    return {**document, 'blocks': [walk(node) for node in document['blocks']]}


def image_ids(document):
    return sorted({node['imageId'] for node in nodes(document) if node.get('type')=='image'})


def project_node(node):
    kind = node.get('type')
    if kind in ('paragraph','heading'): return ''.join(r['text'] for r in node['runs'])
    if kind == 'divider': return ''
    if kind == 'code': return node['text']
    if kind in ('image','embed'):
        first = node['alt'] if kind=='image' else 'youtube:'+node['resourceId']
        caption = ''.join(r['text'] for r in node['caption'])
        return '\n'.join(v for v in (first,caption) if v)
    if kind=='table': return '\n'.join('\t'.join(project_node(cell) for cell in row['cells']) for row in node['rows'])
    if kind=='list': return '\n'.join('\n'.join(project_node(b) for b in item['blocks']) for item in node['items'])
    if kind=='columns': return '\n\n'.join(project_node(c) for c in node['columns'])
    return '\n\n'.join(project_node(b) for b in node.get('blocks',[]))


def text_projection(document): return '\n\n'.join(project_node(n) for n in document['blocks'])


def kept_order(values):
    """Indices of a longest strictly increasing subsequence of distinct values.

    Among the longest ones, returns the lexicographically smallest index set,
    i.e. earlier candidate positions stay in place (post-blocks-v1, #112).
    """
    # longest[i]: length of the longest increasing run starting at i.
    longest = [0]*len(values); tails = []
    for i in range(len(values)-1, -1, -1):
        # Reverse scan: increasing to the right == decreasing to the left.
        k = bisect_left(tails, -values[i])
        if k == len(tails): tails.append(-values[i])
        else: tails[k] = -values[i]
        longest[i] = k+1
    kept, need, last = set(), max(longest, default=0), None
    for i, value in enumerate(values):
        if need and longest[i] == need and (last is None or value > last):
            kept.add(i); need -= 1; last = value
    return kept


def format_changes(base, candidate):
    left, right = list(nodes(base)), list(nodes(candidate))
    by_id = {n['id']:n for n in left}; used = set(); changes = []
    buckets = defaultdict(list)
    for node in left: buckets[(node.get('type'),project_node(node))].append(node)
    # Reserve all exact-ID matches before fallback, including IDs appearing
    # later in the candidate. Each source node can be consumed only once.
    reserved = set(by_id) & {n['id'] for n in right}
    right_counts = Counter((n.get('type'),project_node(n)) for n in right if n['id'] not in reserved)
    def locations(document):
        result = {}
        def walk(children, parent, field):
            for index, child in enumerate(children):
                result[child['id']] = (parent,field,index)
                for key in CHILDREN: walk(child.get(key,[]),child['id'],key)
        walk(document['blocks'],None,'blocks')
        return result
    old_locations, new_locations = locations(base), locations(candidate)
    def local(node): return {k:v for k,v in node.items() if k not in (*CHILDREN,'id')}
    pairs = []
    matched_ids = {}
    for node in right:
        old = by_id.get(node['id']) if node['id'] not in used else None; ambiguous = False
        if old is None:
            key = (node.get('type'),project_node(node))
            matches = [n for n in buckets[key] if n['id'] not in used and n['id'] not in reserved]
            if matches: old=matches[0]; ambiguous=len(matches)>1 or right_counts[key]>1
        pairs.append((node, old, ambiguous))
        if old is not None:
            used.add(old['id'])
            matched_ids[node['id']] = old['id']
    # Siblings that stayed under the same (matched) parent and field keep the
    # longest common subsequence of base and candidate order; only the rest
    # moved. Insertions, removals and reparented nodes never shift others (#112).
    siblings = defaultdict(list)
    for node, old, _ in pairs:
        if old is None: continue
        old_location, new_location = old_locations[old['id']], new_locations[node['id']]
        if old_location[:2] == (matched_ids.get(new_location[0], new_location[0]), new_location[1]):
            siblings[old_location[:2]].append((new_location[2], old_location[2], node['id']))
    reordered = set()
    for group in siblings.values():
        group.sort(); kept = kept_order([old_index for _, old_index, _ in group])
        reordered.update(identity for i, (_, _, identity) in enumerate(group) if i not in kept)
    # Compare relationships in the matched base-ID space, including fallback
    # parents whose UUID changed only because conversion used a new seed.
    for node, old, ambiguous in pairs:
        if old is None:
            changes.append({'baseBlockId':None,'candidateBlockId':node['id'],'kind':'added','changedProperties':['structure']}); continue
        a,b = local(old),local(node)
        keys = sorted(k for k in a.keys()|b.keys() if a.get(k)!=b.get(k))
        old_location, new_location = old_locations[old['id']], new_locations[node['id']]
        new_parent = matched_ids.get(new_location[0], new_location[0])
        reparented = old_location[:2] != (new_parent, new_location[1])
        moved = old_location[2] != new_location[2] if reparented else node['id'] in reordered
        if reparented: keys.append('parent')
        if moved: keys.append('position')
        if keys or moved or ambiguous:
            kind = 'ambiguous' if ambiguous else 'layout' if reparented or any(k in keys for k in ('width','columnWidths','type','ordered','start')) else 'moved' if moved else 'format-only'
            changes.append({'baseBlockId':old['id'],'candidateBlockId':node['id'],'kind':kind,'changedProperties':keys or ['structure']})
    for node in left:
        if node['id'] not in used: changes.append({'baseBlockId':node['id'],'candidateBlockId':None,'kind':'removed','changedProperties':['structure']})
    return changes


def markdown_projection(document, base_path=''):
    """Readable supported-structure projection; formatSummary declares losses."""
    def escape(value): return re.sub(r'([\\`*_{}\[\]()#+.!|>~-])', r'\\\1', value)
    def inline(runs):
        result=[]
        for run in runs:
            value=escape(run['text'])
            for mark in run['marks']:
                if mark=='code':
                    fence='`'*(max([len(m) for m in re.findall(r'`+',run['text'])]+[0])+1)
                    value=fence+' '+run['text']+' '+fence
                elif mark in ('bold','italic','strike'):
                    token={'bold':'**','italic':'*','strike':'~~'}[mark]; value=token+value+token
            if run.get('link'): value='['+value+']('+run['link'].replace('(', '%28').replace(')', '%29')+')'
            result.append(value)
        return ''.join(result)
    def block(node):
        kind=node.get('type')
        if kind=='paragraph': return inline(node['runs'])
        if kind=='heading': return '#'*node['level']+' '+inline(node['runs'])
        if kind=='divider': return '---'
        if kind=='code':
            fence='`'*(max([len(m) for m in re.findall(r'`+',node['text'])]+[2])+1)
            return fence+node['language']+'\n'+node['text']+('' if node['text'].endswith('\n') else '\n')+fence
        if kind=='image': return '!['+escape(node['alt'])+']('+base_path.rstrip('/')+'/api/media/post-images/'+node['imageId']+')'
        if kind=='embed': return 'https://www.youtube.com/watch?v='+node['resourceId']
        if kind=='quote': return '\n'.join('> '+line for line in '\n\n'.join(block(b) for b in node['blocks']).split('\n'))
        if kind=='list':
            lines=[]
            for i,item in enumerate(node['items']):
                marker=str(node.get('start',1)+i)+'. ' if node['ordered'] else '- '
                lines.append(marker+block(item['blocks'][0]).replace('\n','\n'+' '*len(marker)))
                if len(item['blocks'])>1: lines.extend(' '*len(marker)+line for line in block(item['blocks'][1]).split('\n'))
            return '\n'.join(lines)
        if kind=='table':
            rows=['| '+' | '.join(' '.join(block(p) for p in c['blocks']).replace('\n',' ') for c in r['cells'])+' |' for r in node['rows']]
            # Headerless tables have no lossless GFM form; text projection keeps all rows.
            if not node['rows'][0]['header']: return escape(project_node(node))
            rows.insert(1,'| '+' | '.join('---' for _ in node['rows'][0]['cells'])+' |')
            return '\n'.join(rows)
        if kind=='columns': return '\n\n'.join(block(c) for c in node['columns'])
        return '\n\n'.join(block(b) for b in node.get('blocks',[]))
    return '\n\n'.join(block(n) for n in document['blocks'])


LOSSY = ('color', 'fontSize', 'underline', 'align', 'widthPercent', 'caption', 'background',
         'columnWidths', 'columns', 'embed', 'cellParagraphLayout', 'headerlessTableLayout')
LOSSY_MESSAGE = 'Markdown projection cannot preserve all block formatting; compare formatChanges before accepting.'
# Fixed value served before #107; idempotent results stored then still carry it.
LEGACY_FORMAT_SUMMARY = {'lossy':True,'omittedProperties':['color','fontSize','underline','align','widthPercent','columnWidths','caption','background','columns','cellParagraphLayout','headerlessTableLayout'],
                         'message':LOSSY_MESSAGE}


def markdown_losses(document):
    """Nodes whose canonical properties markdown_projection -> convert cannot keep.

    Returns [{'id', 'properties'}] in document order, properties in LOSSY order.
    """
    result = []
    def runs(node):
        found = set()
        for run in node.get('runs', []) + node.get('caption', []):
            for mark in run['marks']:
                if mark == 'underline': found.add('underline')
                elif isinstance(mark, dict): found.update(mark)
        return found
    def walk(node, cell=False):
        kind = node.get('type'); found = runs(node)
        if node.get('align', 'left') != 'left': found.add('align')
        if kind == 'image' and node.get('widthPercent', 100) != 100: found.add('widthPercent')
        if kind in ('image', 'embed') and node.get('caption'): found.add('caption')
        if kind in ('columns', 'embed'): found.add(kind)
        if kind == 'table':
            if 'columnWidths' in node: found.add('columnWidths')
            if not node['rows'][0].get('header'): found.add('headerlessTableLayout')
        if cell:
            if 'background' in node: found.add('background')
            if len(node['blocks']) > 1: found.add('cellParagraphLayout')
        if found: result.append({'id': node['id'], 'properties': [name for name in LOSSY if name in found]})
        for key in CHILDREN:
            for child in node.get(key, []): walk(child, key == 'cells')
    for node in document['blocks']: walk(node)
    return result


def format_summary(document):
    found = {name for node in markdown_losses(document) for name in node['properties']}
    omitted = [name for name in LOSSY if name in found]
    return {'lossy': bool(omitted), 'omittedProperties': omitted, 'message': LOSSY_MESSAGE if omitted else ''}


EXCERPT_SOFT, EXCERPT_HARD = 200, 400
SENTENCE_END = re.compile(r'(?<=[.!?。…])\s+')


def excerpt(document):
    """#119 C1/C2: whole sentences from paragraph text only, for list cards.

    Headings, code, tables, images, embeds and dividers never contribute; paragraphs nested in lists, quotes and
    columns do. Computed on read, so existing releases get it without changing their snapshots."""
    paragraphs = []
    def walk(node):
        kind = node.get('type')
        if kind == 'paragraph':
            text = ' '.join(''.join(run['text'] for run in node['runs']).split())
            if text: paragraphs.append(text)
        elif kind == 'list':
            for item in node['items']:
                for child in item['blocks']: walk(child)
        elif kind == 'quote':
            for child in node['blocks']: walk(child)
        elif kind == 'columns':
            for column in node['columns']:
                for child in column['blocks']: walk(child)
    for node in document.get('blocks', []): walk(node)
    sentences = [part for text in paragraphs for part in SENTENCE_END.split(text) if part]
    if not sentences: return ''
    first = sentences[0]
    if len(first) > EXCERPT_SOFT:
        if len(first) <= EXCERPT_HARD: return first
        cut = first[:EXCERPT_HARD - 1]  # the ellipsis counts toward the hard cap (review minor)
        space = cut.rfind(' ')
        return (cut[:space] if space > 0 else cut).rstrip() + '…'
    result = first
    for sentence in sentences[1:]:
        if len(result) + 1 + len(sentence) > EXCERPT_SOFT: break
        result += ' ' + sentence
    return result
