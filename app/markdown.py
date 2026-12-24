"""Markdown-it extension: wikilinks are inline syntax, never parsed in code."""
import unicodedata
from urllib.parse import quote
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
        token.attrs={'href':'/?title='+quote(target)+('&anchor='+quote(slug(section)) if section else '')}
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
    return sorted({t.meta['wiki_target'] for block in md.parse(body) for t in (block.children or []) if t.meta.get('wiki_target')})
