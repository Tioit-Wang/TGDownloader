import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
const { outputText } = ts.transpileModule(readFileSync(new URL('./CatalogStatus.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
});
const api = {};
new Function('exports', 'require', outputText)(api, createRequire(import.meta.url));
const render = (remote, local, versions) => renderToStaticMarkup(api.CatalogStatus({remote,local,versions}));
test('normal is unobtrusive; all exceptional states have accessible hover explanations', () => {
  assert.equal(render('normal','available'), '');
  for (const [state, hint] of Object.entries({deleted:'确认删除', replaced:'远端已替换', denied:'无权访问', unknown:'暂时无法核验'})) {
    const markup = render(state, 'missing');
    for (const attr of ['title', 'aria-label']) {
      assert.match(markup, new RegExp(`${attr}="[^"]*${hint}`));
      assert.match(markup, new RegExp(`${attr}="本地文件缺失`));
    }
  }
  assert.match(render('normal','otherDirectory',2), /2 个版本.*其他目录/);
});
