
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, renderToString, serializeState, hydrateScript, parseHydrate } from '../src/ssr.mjs';

test('转义五个字符', () => {
  assert.equal(escapeHtml(`<a href="x">&'`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
});
test('渲染文本节点', () => {
  assert.equal(renderToString('hi'), 'hi');
});
test('渲染标签与属性', () => {
  assert.equal(renderToString({ tag: 'p', props: { id: 'a' }, children: ['x'] }), '<p id="a">x</p>');
});
test('文本内容被转义', () => {
  assert.equal(renderToString('<b>'), '&lt;b&gt;');
});
test('属性值被转义', () => {
  assert.equal(renderToString({ tag: 'p', props: { t: '"' }, children: [] }), '<p t="&quot;"></p>');
});
test('嵌套渲染', () => {
  const t = { tag: 'div', children: [{ tag: 'span', children: ['a'] }] };
  assert.equal(renderToString(t), '<div><span>a</span></div>');
});
test('dangerouslyInnerHTML 原样输出', () => {
  const t = { tag: 'div', props: { dangerouslySetInnerHTML: '<i>x</i>' } };
  assert.equal(renderToString(t), '<div><i>x</i></div>');
});
test('序列化转义尖括号', () => {
  assert.ok(!serializeState({ a: '</script>' }).includes('</script>'));
});
test('注水往返', () => {
  const html = hydrateScript('__S__', { n: 1, s: '</script>' });
  assert.deepEqual(parseHydrate(html, '__S__'), { n: 1, s: '</script>' });
});
test('缺失注水返回 null', () => {
  assert.equal(parseHydrate('<div></div>', '__S__'), null);
});
