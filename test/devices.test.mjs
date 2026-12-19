import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Auth} from '../src/auth.mjs';
test('remembered devices survive restart, expire, and can be individually or globally revoked',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'c2w-device-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'settings.json');let a=new Auth(file); a.setPassword('test-password-only');a.setLan(true);
 const req=s=>({headers:{cookie:a.cookie(s).split(';')[0]}});
 const x=a.createSession(false,true), y=a.createSession(false,true), z=a.createSession(false);
 assert.match(a.cookie(x),/Max-Age=2592000/);assert.ok(!fs.readFileSync(file,'utf8').includes(x.id));
 a=new Auth(file);assert.equal(a.getSession(req(z)),null);assert.equal(a.getSession(req(x)).local,false);
 a.revokeRemote(x.id);assert.equal(a.getSession(req(x)),null);assert.ok(a.getSession(req(y)));
 const local=a.createSession(true);a.revokeRemote();assert.equal(a.getSession(req(y)),null);assert.ok(a.getSession(req(local)));
 const exp=a.createSession(false,true);a.settings.devices[0].expires=1;a.save();a=new Auth(file);assert.equal(a.getSession(req(exp)),null);
 const last=a.createSession(false,true);a.setPassword('changed-password');assert.equal(new Auth(file).getSession(req(last)),null);
});
