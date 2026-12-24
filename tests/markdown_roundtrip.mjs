import assert from 'node:assert/strict';
import * as MD from '../frontend/domain/markdown.ts';
const fixtures={
 headings:'# Heading\r\n\r\n## Section\r\nParagraph  \r\n',
 lists:'* alpha\n+ beta\n\n3. third\n4. fourth\n',
 tasks:'- [ ] pending\n- [x] complete\n',
 code:'````javascript\n```\nwindow.__wikiExecuted = true;\n````\n',
 wikilinks:'A [[Note|alias]] and [[Note#Section]].\n',
 frontmatter:'\ufeff---\r\ntags: [private]\r\n---\r\n\r\n# Cafe\u0301  \r\nNo final newline',
 unknown:'<!-- untouched -->\r\n\r\n<Widget prop="never execute" />\r\n{window.__wikiExecuted = true}'
};
for(const [name,raw] of Object.entries(fixtures)){
 assert.equal(MD.applyLf(raw,raw.replace(/\r\n?/g,'\n')),raw,name+' unchanged bytes');
 const blocks=MD.parse(raw);assert.ok(blocks.length,name+' indexed');
 for(const block of blocks){const slice=raw.slice(block.start,block.end),edited=MD.applyLf(slice,slice.replace(/\r\n?/g,'\n')+' revised');const next=raw.slice(0,block.start)+edited+raw.slice(block.end);assert.equal(next.slice(0,block.start),raw.slice(0,block.start));assert.equal(next.slice(block.start+edited.length),raw.slice(block.end));}
}
assert.equal(MD.decode(new TextEncoder().encode(fixtures.frontmatter)),fixtures.frontmatter);
assert.throws(()=>MD.decode(new Uint8Array([0xff,0xfe,0x80])));
console.log(JSON.stringify({ok:true,fixtures:Object.keys(fixtures),unchanged_bytes:true,block_slice_isolation:true,strict_utf8_and_bom:true}));
