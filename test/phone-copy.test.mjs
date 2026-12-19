import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {readWebAsset} from '../src/mobile-assets.mjs';
const src=fs.readFileSync(new URL('../web/phone-copy.js',import.meta.url),'utf8');
test('phone copies plain text from rich replies and delayed code without host calls',async()=>{
 let result,removed=false,listener;
 const window={addEventListener:(k,fn)=>listener=fn,removeEventListener:()=>listener=null};
 const navigator={maxTouchPoints:5};
 const document={body:{append(){}},createElement:()=>({style:{},focus(){},select(){},setSelectionRange(){},remove(){removed=true}}),execCommand(k){assert.equal(k,'copy');listener({clipboardData:{setData:(k,v)=>result=v},preventDefault(){},stopImmediatePropagation(){}});return true}};
 vm.runInNewContext(src,{window,document,navigator,Blob});
 const api=window.__c2wCopy;assert.equal(api.mobile(),true);
 assert.equal(await api.copy({'text/plain':'中文\n    code','text/html':'<b>hi</b>'}),true);assert.equal(result,'中文\n    code');assert.ok(removed);assert.equal(listener,null);
 assert.equal(await api.copy(Promise.resolve('text')),true);assert.equal(result,'text');
 assert.equal(await api.copy('other',{aborted:true}),false);assert.equal(result,'text');
 window.isSecureContext=true;navigator.clipboard={writeText:async t=>result=t};await api.copy('local');assert.equal(result,'local');
});
test('desktop route stays bound to its clipboard provider',async()=>{
 const raw=Buffer.from('x=>a.appServices.clipboard.writeText(x)');
 const js=await readWebAsset({readAsync:async()=>raw},'app.js');
 for (const mobile of [true,false]) {
  const fn=vm.runInNewContext(js.toString(),{window:{__c2wCopy:{mobile:()=>mobile,copy:x=>'phone:'+x}},a:{appServices:{clipboard:{writeText:x=>'pc:'+x}}}});
  assert.equal(fn('code'),mobile?'phone:code':'pc:code');
 }
});
