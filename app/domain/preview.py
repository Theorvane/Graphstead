"""Bounded, sanitized Markdown rendering; source is never changed."""
import bleach
from ..markdown import md

def render_preview(body: dict, resolver=None) -> dict:
    text=str(body.get('body',''))
    if len(text.encode())>262144: raise ValueError('Preview exceeds 256 KiB')
    # Metadata is literal data, not a setext heading or executable template.
    import re,html
    metadata=re.match(r'^\ufeff?---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)(?:\r?\n|$)',text)
    env={'resolve_note':resolver} if resolver else {}
    rendered=('<pre>'+html.escape(metadata[0])+'</pre>' if metadata else '')+md.render(text[metadata.end():] if metadata else text,env)
    return {'html':bleach.clean(rendered,tags=['p','br','hr','h1','h2','h3','h4','h5','h6','ul','ol','li','blockquote','pre','code','em','strong','a','table','thead','tbody','tr','th','td'],attributes={'a':['href','title'],'h1':['id'],'h2':['id'],'h3':['id'],'h4':['id'],'h5':['id'],'h6':['id']},protocols=['https','http','mailto'],strip=True)}
