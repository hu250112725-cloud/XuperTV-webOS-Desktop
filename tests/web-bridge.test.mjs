import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

const source = readFileSync(new URL('../src/web-bridge.ts', import.meta.url), 'utf8')
  .replace(/^export /gm, '').replace('import.meta', '({env:{}})').replace("import('hls.js')", 'loadHls()');
const { code } = transformSync(source + '\nglobalThis.invoke = webInvoke;', {loader:'ts'});

function browser(loadHls = () => { throw Error('unexpected import'); }) {
  const store = new Map();
  const video = {style:{}, addEventListener(){}, pause(){}, play:async()=>{}, load(){},
    canPlayType:()=>'', removeAttribute(){}, buffered:{length:0}, currentTime:0};
  const env = {window:{}, loadHls, document:{body:{appendChild(){}},createElement:()=>video},
    localStorage:{getItem:k=>store.get(k), setItem:(k,v)=>store.set(k,v)}};
  runInNewContext(code,env);
  return {invoke:env.invoke,video};
}

test('web: borrar y limitar progreso respeta perfiles',async()=>{
  const {invoke}=browser();
  const save=(profile_id,item_id)=>invoke('save_watch_progress',{row:{profile_id,item_id}});
  const list=profileId=>invoke('get_watch_progress_list',{profileId});
  await save('a','first');
  for(let i=0;i<65;i++) await save('b','video-'+i);
  assert.equal((await list('a')).length,1);
  assert.equal((await list('b')).length,60);
  await invoke('delete_watch_progress',{profileId:'b',itemId:'video-64'});
  assert.equal((await list('b')).length,59);
  await invoke('clear_watch_progress',{profileId:'b'});
  assert.equal((await list('b')).length,0);
  assert.equal((await list('a')).length,1);
});

test('web: MP4 silenciado evita cargar HLS y no inventa FPS',async()=>{
  const {invoke,video}=browser();
  await invoke('mpv_open',{url:'local.mp4',muted:true});
  const st=await invoke('mpv_status');
  assert.ok(st.muted && st.active);
  assert.equal(st.fps,0);
  video.ended=true;
  assert.equal((await invoke('mpv_status')).active,false);
});

test('web: una importación HLS tardía no sustituye la sesión nueva',async()=>{
  let finish;
  const {invoke,video}=browser(()=>new Promise(r=>finish=r));
  const old=invoke('mpv_open',{url:'pending.m3u8'});
  await invoke('mpv_open',{url:'next.mp4'});
  finish({default:{isSupported(){throw Error('stale session');}}});
  await old;
  assert.equal(video.src,'next.mp4');
});
