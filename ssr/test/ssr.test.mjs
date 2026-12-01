
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeHtml, renderToString, serializeState, hydrateScript, parseHydrate,
  serializeForInlineScript, inlineStateScript,
  diffTrees, assertHydrationMatch, checkDeterministic, userBlockStrategy,
} from '../src/ssr.mjs';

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

// --- 注水转义清单 ---
test('内联脚本：尖括号与 & 全部 unicode 转义，不出现可闭合 script 的序列', () => {
  const out = serializeForInlineScript({ html: '</script><script>alert(1)</script>', amp: 'a&b' });
  assert.ok(!out.includes('</script>'));
  assert.ok(!out.includes('<'));
  assert.ok(!out.includes('>'));
  assert.ok(!out.includes('&'));
  // 转义后仍是合法 JSON 语义：取回原值
  assert.deepEqual(JSON.parse(out), { html: '</script><script>alert(1)</script>', amp: 'a&b' });
});

test('内联脚本：U+2028/U+2029 被转义，输出里只剩 ASCII', () => {
  const out = serializeForInlineScript({ ls: 'a\u2028b', ps: 'c\u2029d' });
  assert.ok(!/[\u2028\u2029]/.test(out));
  assert.ok(out.includes('\\u2028'));
  assert.ok(out.includes('\\u2029'));
  assert.deepEqual(JSON.parse(out), { ls: 'a\u2028b', ps: 'c\u2029d' });
});

test('内联脚本：<!-- / --> 不会顶穿脚本上下文', () => {
  const out = inlineStateScript('window.__S__', { a: '<!-- x -->' });
  assert.ok(!out.includes('<!--'));
  assert.ok(!out.includes('-->'));
});

// --- 水合一致性检查 ---
test('diffTrees：一致返回 null，不一致给出路径', () => {
  const a = { tag: 'div', children: [{ tag: 'span', children: ['你好'] }] };
  const b = { tag: 'div', children: [{ tag: 'span', children: ['你好'] }] };
  assert.equal(diffTrees(a, b), null);
  const c = { tag: 'div', children: [{ tag: 'span', children: ['你好，张三'] }] };
  const d = diffTrees(a, c);
  assert.equal(d.path, '$.children[0].children[0]');
});

test('diffTrees：props 差异和子节点数量差异', () => {
  assert.equal(diffTrees(
    { tag: 'p', props: { t: '1' } },
    { tag: 'p', props: { t: '2' } },
  ).path, '$.props.t');
  assert.equal(diffTrees(
    { tag: 'p', children: ['a'] },
    { tag: 'p', children: ['a', 'b'] },
  ).path, '$.children.length');
});

test('assertHydrationMatch：不一致直接抛错并带定位信息', () => {
  assert.throws(
    () => assertHydrationMatch({ tag: 'p', children: ['a'] }, { tag: 'p', children: ['b'] }),
    /水合不一致/,
  );
});

test('checkDeterministic：纯渲染两次相同；混入时间戳则判为不确定', () => {
  const pure = (t) => renderToString(t);
  assert.equal(checkDeterministic(pure, { tag: 'p', children: ['x'] }).deterministic, true);

  let tick = 0;
  const flaky = () => renderToString({ tag: 'p', children: [`t=${tick++}`] });
  const r = checkDeterministic(flaky, null);
  assert.equal(r.deterministic, false);
  assert.notEqual(r.first, r.second);
});

// --- 用户区块策略：1/N 决策 ---
test('userBlockStrategy：N=1 走分键缓存，命中率 1', () => {
  const r = userBlockStrategy(1);
  assert.equal(r.strategy, 'vary-user');
  assert.equal(r.hitRate, 1);
  assert.equal(r.cacheKey('/p', 'u1'), 'u=u1|/p');
});

test('userBlockStrategy：默认下界 0.8，只有 N=1 可分键，N=2 起转客户端', () => {
  const r2 = userBlockStrategy(2);
  assert.equal(r2.strategy, 'client-only');
  assert.equal(r2.hitRate, 0.5);
  const r5 = userBlockStrategy(5);
  assert.equal(r5.strategy, 'client-only');
  assert.equal(r5.hitRate, 0.2);
  assert.match(r5.reason, /0\.200 < 下界 0\.8/);
});

test('userBlockStrategy：自定义下界 0.5，边界 N=2 命中、N=3 不命中', () => {
  assert.equal(userBlockStrategy(2, { minHitRate: 0.5 }).strategy, 'vary-user');
  assert.equal(userBlockStrategy(3, { minHitRate: 0.5 }).strategy, 'client-only');
});

test('userBlockStrategy：非法用户数抛错', () => {
  assert.throws(() => userBlockStrategy(0));
  assert.throws(() => userBlockStrategy(1.5));
});
