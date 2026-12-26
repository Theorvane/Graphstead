"""Markdown-it extension: wikilinks are inline syntax, never parsed in code."""
import unicodedata
from urllib.parse import quote,urlsplit,parse_qs
from uuid import UUID
from markdown_it import MarkdownIt
from .chunking import slug

md=MarkdownIt('commonmark',{'html':False,'linkify':False})
def wikilink(state,silent):
    start=state.pos
    if not state.src.startswith('[[',start): return False
    end=state.src.find(']]',start+2)
    if end<0 or end-start>252: return False
    raw=state.src[start+2:end]
    if '\n' in raw: return False
    target=unicodedata.normalize('NFC',raw.split('|',1)[0].split('#',1)[0]).strip()
    section=raw.split('|',1)[0].split('#',1)[1] if '#' in raw.split('|',1)[0] else ''
    if not target: return False
    if not silent:
        token=state.push('link_open','a',1)
        resolver=state.env.get('resolve_note')
        resolved=resolver(target) if resolver else None
        # Missing, hidden and ambiguous titles render identically: only the
        # author's own text is echoed, so the client can offer a new note.
        # An unresolved ID has no title to create and stays inert.
        if resolver and not resolved and target.startswith('id:'):href='#'
        else:
            href='/?note='+quote(resolved) if resolved else '/?title='+quote(target)
            if section:href+='&anchor='+quote(slug(section))
        token.attrs={'href':href}
        token.meta={'wiki_target':target,'wiki_anchor':slug(section) if section else ''}
        token=state.push('text','',0);token.content=raw.split('|',1)[-1]
        state.push('link_close','a',-1)
    state.pos=end+2
    return True
md.inline.ruler.before('link','wikilink',wikilink)
def heading_open(tokens,idx,options,env):
    name=slug(tokens[idx+1].content);counts=env.setdefault('heading_anchors',{});n=counts.get(name,0);counts[name]=n+1
    tokens[idx].attrSet('id',name+('-'+str(n) if n else ''))
    return md.renderer.renderToken(tokens,idx,options,env)
md.renderer.rules['heading_open']=heading_open

def targets(body):
    result=set()
    for block in md.parse(body):
        for token in block.children or []:
            if token.meta.get('wiki_target'):result.add(token.meta['wiki_target'])
            elif token.type=='link_open':
                url=urlsplit(token.attrGet('href') or '')
                if url.scheme or url.netloc or url.path not in ('','/'):continue
                nid=parse_qs(url.query).get('note',[])
                if len(nid)==1:
                    try:result.add('id:'+str(UUID(nid[0])))
                    except ValueError:pass
    return sorted(result)
