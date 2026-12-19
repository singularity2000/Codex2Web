import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync(new URL('../web/startup-compat.js', import.meta.url), 'utf8');
test('loader moves before root in legacy WebKit and native implementations are preserved', () => {
  class Element { insertBefore(node, ref) { node.parent.children.splice(node.parent.children.indexOf(node),1); this.children.splice(this.children.indexOf(ref),0,node); node.parent=this; } }
  const body=new Element(), root=new Element(), loader={parent:root};
  body.children=[root]; root.children=[loader];
  vm.runInNewContext(source,{Element});
  body.moveBefore(loader,root);
  assert.deepEqual(body.children,[loader,root]); assert.equal(root.children.length,0);
  const native=()=>{}; Element.prototype.moveBefore=native;
  vm.runInNewContext(source,{Element}); assert.equal(Element.prototype.moveBefore,native);
});
