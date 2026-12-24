"""Section-aware bounded chunks with line/anchor provenance; no source rewrite."""
import hashlib,re,unicodedata
VERSION='markdown-sections-v1'
def slug(text):
    text=unicodedata.normalize('NFC',text).lower()
    return re.sub(r'[^\w\- ]','',text).strip().replace(' ','-') or 'section'
def sections(body):
    lines=body.splitlines(keepends=True);starts=[];counts={};fence=None;metadata_end=-1
    if lines and lines[0].lstrip('\ufeff').strip()=='---':
        metadata_end=next((i for i,line in enumerate(lines[1:],1) if line.strip() in ['---','...']),-1)
    for i,line in enumerate(lines):
        if i<=metadata_end:continue
        marker=re.match(r'^\s{0,3}(`{3,}|~{3,})',line)
        if marker:
            if fence is None:fence=(marker[1][0],len(marker[1]))
            elif marker[1][0]==fence[0] and len(marker[1])>=fence[1]:fence=None
            continue
        h=re.match(r'^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$',line) if fence is None else None
        if h:
            name=h[1];base=slug(name);n=counts.get(base,0);counts[base]=n+1
            starts.append((i,name,base+('-'+str(n) if n else '')))
    if not starts or starts[0][0]!=0:starts.insert(0,(0,'Introduction','introduction'))
    result=[]
    for j,(start,heading,anchor) in enumerate(starts):
        end=starts[j+1][0] if j+1<len(starts) else len(lines)
        # Whole lines where possible; very long lines are sliced with overlap.
        text=''.join(lines[start:end]);offset=0
        while offset<len(text) or (not text and offset==0):
            cut=min(offset+900,len(text))
            if cut<len(text):
                newline=text.rfind('\n',offset+350,cut)
                if newline>=0:cut=newline+1
            chunk=text[offset:cut]
            if chunk.strip():result.append({'heading':heading,'anchor':anchor,'start_line':start+text[:offset].count('\n')+1,'end_line':start+text[:cut].count('\n')+1,'content':chunk,'content_hash':hashlib.sha256(chunk.encode()).hexdigest()})
            if cut>=len(text):break
            offset=max(offset+1,cut-120)
    return result or [{'heading':'Introduction','anchor':'introduction','start_line':1,'end_line':1,'content':'','content_hash':hashlib.sha256(b'').hexdigest()}]
