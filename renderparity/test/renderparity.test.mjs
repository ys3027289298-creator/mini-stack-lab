
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeColor, parseStyle, parseStylesheet, buildRenderTree,
  canonicalTree, renderFingerprint, diffTrees, complexity, compareCost,
  estimateCompareCost, parityCheck, batchParity, collectHiddenText,
  scanProhibited, plainText, plainTextTree, decodeEntities,
} from '../src/renderparity.mjs';

const DESC_WITH_HIDDEN_VIOLATION = '<p>正品好货，假一赔十</p><span style="display:none">违禁词X</span>';

test('颜色归一化支持 hex 简写/全写/rgb/命名色', () => {
  assert.equal(normalizeColor('#fff'), 'ffffff');
  assert.equal(normalizeColor('#FFFFFF'), 'ffffff');
  assert.equal(normalizeColor('rgb(255, 255, 255)'), 'ffffff');
  assert.equal(normalizeColor('white'), 'ffffff');
  assert.equal(normalizeColor('#f00'), 'ff0000');
  assert.equal(normalizeColor('not-a-color'), null);
});

test('实体解码', () => {
  assert.equal(decodeEntities('a&amp;b&lt;c'), 'a&b<c');
  assert.equal(decodeEntities('&#39;'), "'");
  assert.equal(decodeEntities('&#x4e2d;'), '中');
});

test('parseStyle 键值小写、忽略空声明', () => {
  assert.deepEqual(parseStyle('DISPLAY: None; Color: RED;'), { display: 'none', color: 'red' });
  assert.deepEqual(parseStyle('onlykey;'), {});
});

test('样式表解析类选择器规则', () => {
  const rules = parseStylesheet('.hide { display: none; } p.big { font-size: 20px; }');
  assert.equal(rules.length, 2);
  assert.equal(rules[0].selector, '.hide');
  assert.equal(rules[0].decls.display, 'none');
});

test('基础结构：标签、文本、嵌套', () => {
  const tree = buildRenderTree('<p>你好<strong>世界</strong></p>');
  const p = tree.children[0];
  assert.equal(p.type, 'element');
  assert.equal(p.tag, 'p');
  assert.equal(p.children[0].type, 'text');
  assert.equal(p.children[0].text, '你好');
  assert.equal(p.children[1].tag, 'strong');
  assert.equal(p.children[1].children[0].text, '世界');
});

test('display:none 元素被标注为隐藏且子文本继承不可见', () => {
  const tree = buildRenderTree(DESC_WITH_HIDDEN_VIOLATION);
  const span = tree.children[1];
  assert.equal(span.hiddenBy, 'display:none');
  assert.equal(span.effectiveVisible, false);
  assert.equal(span.children[0].effectiveVisible, false);
  assert.equal(span.children[0].effectiveHiddenBy, 'display:none');
});

test('visibility:hidden 与 opacity:0 都判为隐藏', () => {
  assert.equal(buildRenderTree('<span style="visibility:hidden">a</span>').children[0].hiddenBy, 'visibility:hidden');
  assert.equal(buildRenderTree('<span style="opacity:0">a</span>').children[0].hiddenBy, 'opacity:0');
  assert.equal(buildRenderTree('<span style="opacity:0.0">a</span>').children[0].hiddenBy, 'opacity:0');
});

test('白字白底判为隐藏样式，红字白底正常可见', () => {
  const white = buildRenderTree('<span style="color:#ffffff">隐形违规</span>').children[0];
  assert.equal(white.hiddenBy, 'color-matches-background');
  const red = buildRenderTree('<span style="color:#ff0000">正常文字</span>').children[0];
  assert.equal(red.hiddenBy, null);
  assert.equal(red.effectiveVisible, true);
});

test('祖先隐藏向下传导：display:none 容器内的子元素整体不可见', () => {
  const tree = buildRenderTree('<div style="display:none"><span>嵌套内容</span></div>');
  const div = tree.children[0];
  const span = div.children[0];
  assert.equal(span.hiddenBy, null); // 自己没有隐藏声明
  assert.equal(span.effectiveHiddenBy, 'display:none'); // 但被祖先传导
  assert.equal(span.effectiveVisible, false);
});

test('<style> 里的类选择器隐藏规则同样生效', () => {
  const html = '<style>.violate { display: none; }</style><p class="violate">隐藏的违规描述</p>';
  const p = buildRenderTree(html).children[0];
  assert.equal(p.hiddenBy, 'display:none');
});

test('外部注入的共享样式规则与内联规则走同一套引擎', () => {
  const html = '<p class="secret">内容</p>';
  const withRules = buildRenderTree(html, { stylesheet: '.secret{visibility:hidden}' });
  assert.equal(withRules.children[0].effectiveVisible, false);
  const without = buildRenderTree(html);
  assert.equal(without.children[0].effectiveVisible, true);
  assert.notEqual(renderFingerprint(withRules), renderFingerprint(without));
});

test('写法不同但语义相同的富文本算出同一指纹（属性顺序/大小写/引号/空白）', () => {
  const a = '<span class="x" style="display:none">违禁词X</span>';
  const b = `<span style='DISPLAY: NONE;' class="x">违禁词X</span>`;
  const ra = parityCheck({ review: a, detail: b });
  assert.equal(ra.equal, true);
  assert.equal(ra.alarm, false);
  assert.equal(ra.fingerprintReview, ra.fingerprintDetail);
  assert.deepEqual(diffTrees(buildRenderTree(a), buildRenderTree(b)), []);
});

test('双端渲染树不同（隐藏样式分歧）时 parityCheck 报警并给出差异', () => {
  const review = DESC_WITH_HIDDEN_VIOLATION; // 审核台侧：带 display:none
  const detail = '<p>正品好货，假一赔十</p><span>违禁词X</span>'; // 详情页侧：未隐藏
  const r = parityCheck({ review, detail });
  assert.equal(r.equal, false);
  assert.equal(r.alarm, true);
  const kinds = r.diffs.map((d) => d.kind);
  assert.ok(kinds.includes('visible'));
  assert.ok(kinds.includes('hidden_by'));
});

test('两侧都用共享规则构建同一内容时比对通过（同一份渲染树）', () => {
  const html = DESC_WITH_HIDDEN_VIOLATION;
  const treeFromSharedRule = buildRenderTree(html); // 详情页服务用共享模块算出的树
  const r = parityCheck({ review: html, detail: treeFromSharedRule }); // 审核台传 HTML
  assert.equal(r.alarm, false);
  assert.equal(r.equal, true);
});

test('旧审核台纯文本投影与共享渲染树不一致 → 差异非空、指纹不同', () => {
  const shared = buildRenderTree(DESC_WITH_HIDDEN_VIOLATION);
  const legacy = plainTextTree(DESC_WITH_HIDDEN_VIOLATION);
  const diffs = diffTrees(shared, legacy);
  assert.ok(diffs.length > 0);
  assert.notEqual(renderFingerprint(shared), renderFingerprint(legacy));
  // 旧纯文本抽取会把隐藏文本也抽出来，但完全丢失可见性/结构信息
  assert.match(plainText(DESC_WITH_HIDDEN_VIOLATION), /违禁词X/);
  assert.equal(plainText('<p>  a   b </p>'), 'a b');
});

test('collectHiddenText 捞出行藏在隐藏样式里的文本及原因', () => {
  const tree = buildRenderTree(DESC_WITH_HIDDEN_VIOLATION);
  const hidden = collectHiddenText(tree);
  assert.equal(hidden.length, 1);
  assert.equal(hidden[0].text, '违禁词X');
  assert.equal(hidden[0].reason, 'display:none');
});

test('scanProhibited 对隐藏违禁词同样命中并标注 hidden', () => {
  const tree = buildRenderTree(DESC_WITH_HIDDEN_VIOLATION);
  const hits = scanProhibited(tree, ['违禁词X', '假一赔十']);
  const hiddenHit = hits.find((h) => h.word === '违禁词X');
  assert.ok(hiddenHit);
  assert.equal(hiddenHit.hidden, true);
  assert.equal(hiddenHit.reason, 'display:none');
  const visibleHit = hits.find((h) => h.word === '假一赔十');
  assert.equal(visibleHit.hidden, false);
});

test('复杂度随节点/文本/样式增长，成本分档', () => {
  const small = estimateCompareCost('<p>hi</p>');
  assert.equal(small.cost.tier, 'light');
  assert.ok(small.cost.units > 0);
  const richHtml = `<div>${Array.from({ length: 40 }, (_, i) => `<span style="color:red;display:block">样式节点${i}${'字'.repeat(20)}</span>`).join('')}</div>`;
  const rich = estimateCompareCost(richHtml);
  assert.ok(rich.complexity.elements >= 41);
  assert.ok(rich.complexity.styleDecls >= 80);
  assert.ok(rich.cost.units > small.cost.units);
  assert.equal(compareCost({ elements: 200, textChars: 2000, styleDecls: 100, maxDepth: 6 }).tier, 'heavy');
  assert.equal(compareCost({ elements: 1, textChars: 10, styleDecls: 0, maxDepth: 2 }).tier, 'light');
});

test('parityCheck 结果携带由复杂度定出的比对开销', () => {
  const r = parityCheck({ review: '<p>x</p>', detail: '<p>x</p>' });
  assert.ok(r.cost.units > 0);
  assert.equal(r.cost.estimatedOps, r.cost.units * 3);
});

test('batchParity 汇总报警数量与总开销', () => {
  const report = batchParity([
    { id: 'same', review: '<p>a</p>', detail: '<p>a</p>' },
    { id: 'diverge', review: '<span style="display:none">x</span>', detail: '<span>x</span>' },
    { id: 'same2', review: '<p>b</p>', detail: '<p>b</p>' },
  ]);
  assert.equal(report.total, 3);
  assert.equal(report.alarmCount, 1);
  assert.equal(report.alarms[0].id, 'diverge');
  assert.ok(report.costUnits > 0);
});

test('canonicalTree 输出可被 JSON 序列化的规范结构', () => {
  const tree = buildRenderTree('<b style="color:red">x</b>');
  const canon = canonicalTree(tree);
  assert.equal(canon.t, 'root');
  assert.doesNotThrow(() => JSON.stringify(canon));
});
