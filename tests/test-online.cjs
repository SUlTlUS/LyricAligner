const fs = require('node:fs');
const vm = require('node:vm');
const {execFileSync} = require('node:child_process');
const assert = require('node:assert/strict');
const {test} = require('node:test');
const path = require('node:path');
const root = path.resolve(__dirname, '../../HubertFA');
const text = fs.readFileSync(path.join(root,'test.txt'),'utf8').trim();
const lines = [{time:0,duration:6192,originalLyric:text}];
const storage = Object.create({
	getItem(k) {return this[k] ?? null},
	setItem(k,v) {this[k]=v},
	removeItem(k) {delete this[k]},
});
storage['hubertfa-lyrics-key-path'] = path.join(root, 'rnp.key');
const playing = {trackFileType:'online',resourceTrackId:123};
const store = {getState:()=>({playing}),subscribe(){}};
const callbacks = new Map();
const channel = {call(){},registerCall:{__rnpMultiplexer:{
	addListener(name,cb){callbacks.set(name,cb)},
	removeListener(name){callbacks.delete(name)}
}}};
let requests = 0;
function load(){
	const window = {setTimeout(){}};
	vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..','src','main.js'),'utf8'),{
		window,channel,localStorage:storage,console,Blob,Event,
		document:{dispatchEvent(){},getElementById:()=>({_reactRootContainer:{_internalRoot:{current:{memoizedProps:{store}}}}})},
		betterncm:{fs:{readFileText:()=>fs.readFileSync(path.join(root,'rnp.key'),'ascii')}},
		fetch(...args){if(!String(args[0]).endsWith('/predict'))requests++; return fetch(...args)}
	});
	return window.rnpLyricAlignerBridge;
}
const progress = t => callbacks.get('audioplayer.onPlayProgress')(123,t);
const audio = data => callbacks.get('audioplayer.onAudioData')({data});
test('online playback, seeks, cancellation, persistent timings and local regression', {timeout:30000}, async()=>{
	const data = execFileSync('ffmpeg',['-v','error','-i',path.join(root,'test.wav'),'-ac','2','-ar','48000','-f','s16le','-'],{maxBuffer:2e6});
	const pcm = data.buffer.slice(data.byteOffset,data.byteOffset+data.length);
	const api = load();
	const abort = new AbortController();
	const opts = {songId:'123',lines,signal:abort.signal};
	await api.alignLyrics(opts);
	progress(0);
	audio(pcm.slice(0,192000));
	progress(3);
	audio(pcm.slice(192000*3));
	abort.abort();
	assert.equal(callbacks.size,0);
	await new Promise(resolve=>setImmediate(resolve));
	assert.equal(requests,0);
	const update = Promise.withResolvers();
	await api.alignLyrics({songId:'123',lines,onUpdate:v=>{if(!v.source?.predicted)update.resolve(v)}});
	progress(0);
	for(let i=0;i<pcm.byteLength;i+=3840) audio(pcm.slice(i,i+3840));
	progress(7);
	const payload = await update.promise;
	assert.equal(payload.yrc.lyric.match(/\(\d+,\d+,0\)/g).length,Array.from(text).length);
	assert.equal(requests,1);
	assert.ok(!JSON.stringify(storage).includes(text[0]));
	await new Promise(resolve=>setImmediate(resolve));
	assert.equal(callbacks.size,0);
	const replay = load();
	let cached;
	await replay.alignLyrics({songId:'123',lines,onUpdate:v=>cached=v});
	assert.equal(cached.yrc.lyric,payload.yrc.lyric);
	assert.equal(requests,1);
	assert.equal(callbacks.size,0);
	replay.clearCache();
	assert.equal(Object.keys(storage).filter(k=>k.startsWith('hubertfa-lyrics-timing-')).length,0);
	playing.trackFileType='local';
	playing.curPlaying={localTrack:{filename:path.join(root,'test.wav'),encryptFile:true}};
	assert.equal(await replay.alignLyrics({songId:'123',lines}),null);
	playing.curPlaying.localTrack.encryptFile=false;
	const local = await replay.alignLyrics({songId:'123',lines});
	assert.equal(local.yrc.lyric.match(/\(\d+,\d+,0\)/g).length,Array.from(text).length);
	assert.equal(requests,2);
});
