import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { adaptScript } from '../src/mobile-assets.mjs';

const code = 'async ($app,images)=>{const id=$app.getAttachmentGeneration();const value=await $app.pickFiles({imagesOnly:images});if(value) $app.addPickedFiles(value.files);return value}';
test('picker adapts only a single attachment call and preserves the desktop branch and project picker', async () => {
  const stats = {};
  const script = adaptScript(Buffer.from(code), stats).toString();
  assert.equal(stats.picker, 1);
  const owner = { getAttachmentGeneration: () => 1, pickFiles: () => 'desktop', addPickedFiles() {} };
  for (const flag of [true, false]) {
    const run = vm.runInNewContext(script, { __C2W_MOBILE__: { active: () => flag, pick: images => images && 'mobile' } });
    assert.equal(await run(owner, true), flag ? 'mobile' : 'desktop');
  }
  const project = Buffer.from('async app=>await app.pickFiles({imagesOnly:false})');
  assert.equal(adaptScript(project), project);
  const ambiguous = Buffer.from(code + ';' + code);
  assert.equal(adaptScript(ambiguous), ambiguous);
});

test('minified clipboard aliases, compiler directives and rich callbacks work without changing desktop provider binding', async () => {
  const script = Buffer.from('/*copy-to-clipboard-error ClipboardItem*/ async function $c(data,event,done,stop){"use owl ic1:1234";let a=event?.target?.ownerDocument?.defaultView??window;return $a.appServices.clipboard.writeText(data)};$c');
  const stats = {};
  const result = adaptScript(script, stats).toString();
  assert.deepEqual(stats, { rich: 1, plain: 1 });
  let active = true, done = 0;
  const fn = vm.runInNewContext(result, { window: {}, $a: { appServices: { clipboard: { value: 'desktop', writeText() { return this.value; } } } },
    __C2W_MOBILE__: { active: () => active, copy: async (value, signal) => !signal?.aborted && value['text/plain'] === 'text' } });
  const run = aborted => fn({ 'text/plain': 'text' }, {}, () => done++, { aborted });
  assert.equal(await run(false), true);
  assert.equal(await run(true), false);
  assert.equal(done, 1);
  active = false;
  assert.equal(await run(false), 'desktop');
});
