import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {readWebAsset} from '../src/mobile-assets.mjs';
const src=fs.readFileSync(new URL('../web/bridge.js',import.meta.url),'utf8');
test('mobile file selection maps multiple uploads and cancellation to composer results',async()=>{
 let input;
 const document={body:{append(){}},addEventListener(){},createElement(){return {dataset:{},setAttribute(){},remove(){},click(){input=this}}}};
 const window={};const context={window,document,matchMedia:()=>({matches:true}),send:async f=>'C:/attachments/'+f.name};
 vm.runInNewContext(src.slice(src.indexOf('function installMobile'),src.indexOf('  installMobile(sendFile, showNotice);'))+';installMobile(send,()=>{})',context);
 const api=window.__c2wMobile;assert.equal(api.active(),true);
 let result=api.pick(false);assert.equal(input.multiple,true);input.files=[{name:'a.txt',size:10},{name:'b.png',size:15}];await input.onchange();
 assert.deepEqual(Array.from((await result).files,f=>f.fsPath),['C:/attachments/a.txt','C:/attachments/b.png']);
 result=api.pick(true);assert.equal(input.accept,'image/*');input.oncancel();assert.equal(await result,null);
});
test('desktop picker and project selectors are preserved',async()=>{
 const raw=Buffer.from('/*composer.contextAction.filesAndFolders*/async e=>await e.pickFiles({imagesOnly:false})');
 const adapted=await readWebAsset({readAsync:async()=>raw},'composer.js');
 for(const active of [true,false]){
  const pick=vm.runInNewContext(adapted.toString(),{window:{__c2wMobile:{active:()=>active,pick:()=>1}}});
  assert.equal(await pick({pickFiles:()=>2}),active?1:2);
 }
 const dir=Buffer.from('await e.pickFiles({imagesOnly:false})');assert.equal(await readWebAsset({readAsync:async()=>dir},'projects.js'),dir);
});

test('mobile viewport tracks keyboard, browser offset and restored height',()=>{
 const props={}; const viewport={height:800,offsetTop:0,scale:1};
 const sync=vm.runInNewContext(src.slice(src.indexOf('    function syncViewport()'),src.indexOf('    let resizeFrame;'))+';syncViewport',{active:()=>true,viewport,root:{style:{setProperty:(k,v)=>props[k]=v}}});
 sync(); assert.equal(props['--c2w-height'],'800px');
 viewport.height=449.6; viewport.offsetTop=60;sync();assert.equal(props['--c2w-height'],'449px');assert.equal(props['--c2w-top'],'60px');
 viewport.height=800;viewport.offsetTop=0;sync();assert.equal(props['--c2w-height'],'800px');assert.equal(props['--c2w-top'],'0px');
});
test('mobile title reserves only the menu width; desktop motion still applies',async()=>{
 const raw=Buffer.from('/*combinedSidebarSlotWidth:*/b=>{if(!b)return"var(--app-shell-left-panel-width)";return "240px"}');
 const adapted=await readWebAsset({readAsync:async()=>raw},'shell.js');
 for(const active of [true,false]){
  const width=vm.runInNewContext(adapted.toString(),{window:{__c2wMobile:{active:()=>active}}});
  assert.equal(width(true),active?'var(--c2w-title-inset,44px)':'240px');
 }
});
test('workspace tabs reserve the menu on mobile without changing desktop width',async()=>{
 const raw=Buffer.from('/*titleBarLeftInset:nb*/Z=()=>{let e=e3.get()-(e7?0:tn.get());return e}');
 const adapted=await readWebAsset({readAsync:async()=>raw},'tabs.js');
 for (const active of [true,false]) {
  const measure=vm.runInNewContext(adapted.toString(),{window:{__c2wMobile:{active:()=>active}},e3:{get:()=>240},e7:true});
  assert.equal(measure(),active?44:240);
 }
});
