import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp, chunkPlan, validatePost } from './server.mjs';

const creator = { creator_nickname: 'Test Creator', creator_username: 'test',
  privacy_level_options: ['SELF_ONLY','PUBLIC_TO_EVERYONE'], max_video_post_duration_sec: 60,
  comment_disabled: true, duet_disabled: false, stitch_disabled: true };
const input = { size: 4, mime: 'video/mp4', duration: 5, title: 'My original video',
  privacy: 'SELF_ONLY', consent: true, allowComment: true, allowDuet: true };
test('chunk boundaries retain trailing bytes and respect minimum chunk size', () => {
  for (const size of [1, 4194304, 8388608, 8388609, 16777215, 16777216, 512*1048576]) {
    const p = chunkPlan(size), final = size - (p.total_chunk_count-1)*p.chunk_size;
    assert.ok(final > 0 && final <= 128*1048576);
    assert.equal((p.total_chunk_count-1)*p.chunk_size + final, size);
    assert.ok(p.total_chunk_count === 1 || p.chunk_size >= 5*1048576);
  }
  assert.throws(() => chunkPlan(0)); assert.throws(() => chunkPlan(512*1048576+1));
});
test('consent, privacy, duration, commercial disclosure and creator restrictions', () => {
  const post = validatePost(input, creator, true);
  assert.equal(post.disable_comment,true); assert.equal(post.disable_duet,false); assert.equal(post.disable_stitch,true);
  for (const change of [{consent:false},{privacy:'PUBLIC_TO_EVERYONE'},{duration:61},
    {duration:NaN},{title:'a'.repeat(2201)},{commercial:true},{commercial:true,branded:true}]) {
    assert.throws(() => validatePost({...input,...change}, creator, true));
  }
});
test('OAuth, CSRF, refresh, upload isolation, sequential transfer and publish status', async t => {
  const calls = [];
  let tokenCount = 0;
  const mock = async (url, opts = {}) => {
    calls.push({url,opts});
    if (url.endsWith('/oauth/token/')) {
      tokenCount++;
      const grant = new URLSearchParams(opts.body);
      if (tokenCount === 2) {assert.equal(grant.get('refresh_token'),'refresh-1');}
      return Response.json({access_token:'access-'+tokenCount, refresh_token:'refresh-'+tokenCount,
        expires_in:tokenCount === 1 ? 0 : 3600, scope:'user.info.basic,video.publish'});
    }
    if (url.endsWith('creator_info/query/')) return Response.json({data:creator,error:{code:'ok'}});
    if (url.endsWith('video/init/')) return Response.json({data:{publish_id:'p1',upload_url:'https://upload.tiktokapis.com/video/test'},error:{code:'ok'}});
    if (url.includes('upload.tiktokapis.com')) {
      assert.equal(opts.headers['Content-Range'],'bytes 0-3/4'); assert.equal(opts.body.length,4);
      return new Response(null,{status:201});
    }
    if (url.endsWith('status/fetch/')) return Response.json({data:{status:'PUBLISH_COMPLETE'},error:{code:'ok'}});
    if (url.endsWith('/oauth/revoke/')) return Response.json({});
    throw new Error('Unexpected URL: '+url);
  };
  const server = createApp({APP_ORIGIN:'https://osin.example',TIKTOK_CLIENT_KEY:'test-key',TIKTOK_CLIENT_SECRET:'test-secret'},mock);
  await new Promise(r=>server.listen(0,'127.0.0.1',r)); t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port;
  let cookie='';
  async function request(route, method='GET', payload, csrf, extra={}) {
    const headers={cookie,...extra};
    if(method!=='GET') {headers.origin='https://osin.example';if(csrf)headers['x-csrf-token']=csrf;}
    let body;
    if(payload instanceof Uint8Array)body=payload;
    else if(payload!==undefined){headers['Content-Type']='application/json';body=JSON.stringify(payload);}
    const r=await fetch(base+route,{method,headers,body,redirect:'manual'});
    const set=r.headers.get('set-cookie');if(set)cookie=set.split(';')[0];
    return r;
  }
  let res=await request('/api/session');let s=await res.json();assert.equal(s.connected,false);
  assert.equal((await request('/api/posts','POST',input,s.csrf)).status,401);
  assert.equal((await request('/auth/start','POST',{})).status,403);
  const foreign=await fetch(base+'/auth/start',{method:'POST',headers:{cookie,origin:'https://evil.example','x-csrf-token':s.csrf}});
  assert.equal(foreign.status,403);
  res=await request('/auth/start','POST',{},s.csrf); const auth=new URL((await res.json()).url);
  assert.equal(auth.searchParams.get('redirect_uri'),'https://osin.example/auth/callback');
  const state=auth.searchParams.get('state');const oldCookie=cookie;
  assert.equal((await request('/auth/callback?state=wrong&code=123')).status,403);
  res=await request('/auth/callback?state='+state+'&code=123');assert.equal(res.status,303);assert.notEqual(cookie,oldCookie);
  assert.equal((await request('/auth/callback?state='+state+'&code=123')).status,403);
  s=await (await request('/api/session')).json();
  assert.equal(s.connected,true);assert.equal(JSON.stringify(s).includes('access-'),false);
  const c=await (await request('/api/creator')).json();
  assert.deepEqual(c.privacy_level_options,['SELF_ONLY']);assert.equal(tokenCount,2);
  res=await request('/api/posts','POST',{...input,consent:false},s.csrf);assert.equal(res.status,400);
  res=await request('/api/posts','POST',input,s.csrf);assert.equal(res.status,201);const task=await res.json();
  assert.equal((await request('/api/posts','POST',input,s.csrf)).status,409);
  assert.equal((await fetch(base+'/api/posts/'+task.id)).status,404);
  res=await request('/api/posts/'+task.id+'/chunk','PUT',new Uint8Array([1,2,3,4]),s.csrf,{'x-offset':'1'});assert.equal(res.status,400);
  res=await request('/api/posts/'+task.id+'/chunk','PUT',new Uint8Array([1,2,3,4]),s.csrf,{'x-offset':'0'});
  assert.equal(res.status,200);assert.equal((await res.json()).complete,true);
  assert.equal((await request('/api/posts/'+task.id+'/chunk','PUT',new Uint8Array([1,2,3,4]),s.csrf,{'x-offset':'0'})).status,409);
  assert.equal((await (await request('/api/posts/'+task.id)).json()).status,'PUBLISH_COMPLETE');
  assert.equal((await request('/api/disconnect','POST',{},s.csrf)).status,200);
  assert.equal((await (await request('/api/session')).json()).connected,false);
  assert.equal(calls.filter(c=>c.url.endsWith('video/init/')).length,1);
});
