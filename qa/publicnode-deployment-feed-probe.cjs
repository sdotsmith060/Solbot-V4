'use strict';
// One-shot PublicNode receipt-latency probe. Node built-ins only; no signing,
// transaction submission, filesystem writes, dependency installs, or RPC calls.
const http2=require('node:http2');
const {performance,monitorEventLoopDelay}=require('node:perf_hooks');
const {Buffer}=require('node:buffer');
const HOST='https://solana-yellowstone-grpc.publicnode.com:443';
const PROGRAM='6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const FRAME_MAX=16*1024*1024, DATA_CAP=8*1024*1024, MAX_UPDATES=5000, SAMPLE_MS=10000, TOTAL_MS=18000;
function varint(n){n=BigInt(n);if(n<0n)throw Error('NEGATIVE_VARINT');const bytes=[];while(n>=128n){bytes.push(Number(n&127n)|128);n>>=7n;}bytes.push(Number(n));return Buffer.from(bytes);}
function readVarint(buf,p){let n=0n;for(let i=0;i<10;i++){if(p>=buf.length)throw Error('TRUNCATED_VARINT');const b=buf[p++];if(i===9&&b>1)throw Error('VARINT_OVERFLOW');n|=BigInt(b&127)<<BigInt(i*7);if(b<128)return [n,p];}throw Error('VARINT_OVERFLOW');}
function field(id,v){const tag=BigInt(id)<<3n;if(typeof v==='number'||typeof v==='bigint')return Buffer.concat([varint(tag),varint(v)]);v=Buffer.from(v);return Buffer.concat([varint(tag|2n),varint(v.length),v]);}
function parse(b){const fields=new Map();let p=0;while(p<b.length){let t;[t,p]=readVarint(b,p);const id=Number(t>>3n),wire=Number(t&7n);if(id<1||id>536870911)throw Error('BAD_FIELD');let v;if(wire===0){[v,p]=readVarint(b,p);}else if(wire===2){let n;[n,p]=readVarint(b,p);if(n>BigInt(b.length-p))throw Error('TRUNCATED_FIELD');const end=p+Number(n);v=b.subarray(p,end);p=end;}else if(wire===1||wire===5){const end=p+(wire===1?8:4);if(end>b.length)throw Error('TRUNCATED_FIXED');v=b.subarray(p,end);p=end;}else throw Error('UNKNOWN_WIRE_TYPE');if(!fields.has(id))fields.set(id,[]);fields.get(id).push(v);}return fields;}
function get(m,id){return m.get(id)?.[0];}
function nested(m,id){const v=get(m,id);if(!Buffer.isBuffer(v))throw Error('MISSING_MESSAGE');return parse(v);}
function num(v){return typeof v==='bigint'&&v<=BigInt(Number.MAX_SAFE_INTEGER)?Number(v):null;}
function frame(b){if(b.length>FRAME_MAX)throw Error('FRAME_TOO_LARGE');const h=Buffer.alloc(5);h.writeUInt32BE(b.length,1);return Buffer.concat([h,b]);}
class Decoder{
 constructor(consume){this.pending=Buffer.alloc(0);this.consume=consume;}
 push(chunk,arrival){this.pending=this.pending.length?Buffer.concat([this.pending,chunk]):chunk;if(this.pending.length>FRAME_MAX+5+65536)throw Error('FRAME_BUFFER_CAP');while(this.pending.length>=5){const flag=this.pending[0],len=this.pending.readUInt32BE(1);if(flag!==0)throw Error('UNSUPPORTED_COMPRESSION');if(len>FRAME_MAX)throw Error('FRAME_TOO_LARGE');if(this.pending.length<5+len)return;const body=this.pending.subarray(5,5+len);this.pending=this.pending.subarray(5+len);this.consume(body,arrival);}}
}
function requestBody(){const entry=Buffer.concat([field(1,'venue'),field(2,Buffer.concat([field(1,0),field(2,0),field(3,PROGRAM)]))]);return Buffer.concat([field(3,entry),field(6,0)]);}
function decodeUpdate(b){const u=parse(b);if(u.has(6))return {ping:true};if(!u.has(4))return null;const tx=nested(u,4),info=nested(tx,1),signature=get(info,1),slot=num(get(tx,2));if(!Buffer.isBuffer(signature)||signature.length!==64||slot===null||slot<=0||get(info,2)===1n||!info.has(4))return null;const meta=nested(info,4);if(meta.has(1))return null;let created=null;if(u.has(11)){const t=nested(u,11),sec=num(get(t,1)),ns=num(get(t,2)??0n);if(sec>0&&ns!==null&&ns>=0&&ns<1e9)created=sec*1000+ns/1e6;}return {signature:signature.toString('hex'),slot,created};}
function dist(values){const a=values.filter(Number.isFinite).sort((a,b)=>a-b);if(!a.length)return null;const q=p=>Math.round(a[Math.max(0,Math.ceil(a.length*p)-1)]*1000)/1000;return {n:a.length,min:q(0),p50:q(.5),p95:q(.95),p99:q(.99),max:q(1)};}
function report(samples,start,end){const rows=[...samples.values()].filter(r=>r.local>=start&&r.local<=end);const ages=rows.map(r=>r.age).filter(Number.isFinite);return {successfulPumpNotifications:rows.length,reportedCreationToReceiptMs:dist(ages),localDecodeMs:dist(rows.map(r=>r.decode)),atLeast50Ms:ages.filter(x=>x>=50).length,atLeast100Ms:ages.filter(x=>x>=100).length,negativeAge:ages.filter(x=>x<0).length};}
function compare(first,second,start,end){
 const pairs=[];for(const [key,a] of first){const b=second.get(key);if(!b||Math.min(a.local,b.local)<start||Math.min(a.local,b.local)>end)continue;pairs.push({a,b});}
 const delta=pairs.map(({a,b})=>b.local-a.local),saved=pairs.map(({a,b})=>a.local-Math.min(a.local,b.local));
 return {paired:pairs.length,firstEarlier:delta.filter(x=>x>1).length,secondEarlier:delta.filter(x=>x< -1).length,within1ms:delta.filter(x=>Math.abs(x)<=1).length,secondMinusFirstMs:dist(delta),potentialPrimaryReceiptTimeSavedMs:dist(saved),pairedPrimaryReportedAgeMs:dist(pairs.map(({a})=>a.age)),pairedEarliestReceiptUsingPrimaryTimestampMs:dist(pairs.map(({a,b})=>Number.isFinite(a.age)?a.age+Math.min(a.local,b.local)-a.local:null))};
}
async function run(){
 const token=process.env.PUBLICNODE_TOKEN||'';if(!/^[a-zA-Z0-9]+$/.test(token))throw Error('PUBLICNODE_TOKEN_MISSING_OR_MALFORMED');
 const dual=process.argv.includes('--dual'),numStreams=dual?2:1;
 const states=Array.from({length:numStreams},(_,i)=>({name:i?'secondary':'primary',samples:new Map(),bytes:0,updates:0,decodeErrors:0,firstValid:null,connectMs:null,error:null,client:null,stream:null}));
 const loop=monitorEventLoopDelay({resolution:5});loop.enable();const began=performance.now();let start=null,end=null,reason=null,collectionTimer=null,hardTimer=null,done;
 const completion=new Promise(resolve=>{done=resolve});
 function stop(why){if(reason)return;reason=why;end=performance.now();clearTimeout(collectionTimer);clearTimeout(hardTimer);for(const s of states){try{s.stream?.close(http2.constants.NGHTTP2_CANCEL);}catch{}try{s.client?.destroy();}catch{}}done();}
 function maybeStart(){if(start!==null||reason||states.some(s=>s.firstValid===null))return;start=performance.now();collectionTimer=setTimeout(()=>stop('SAMPLE_COMPLETE'),SAMPLE_MS);}
 hardTimer=setTimeout(()=>stop('HARD_DEADLINE'),TOTAL_MS);
 for(const s of states){
  try{
   const client=s.client=http2.connect(HOST,{settings:{enablePush:false}});client.on('connect',()=>{s.connectMs=performance.now()-began;});
   client.on('error',e=>{if(reason)return;s.error=String(e.code||'HTTP2_ERROR');stop('CONNECTION_ERROR');});
   const stream=s.stream=client.request({':method':'POST',':path':'/geyser.Geyser/Subscribe','content-type':'application/grpc','te':'trailers','grpc-accept-encoding':'identity','grpc-timeout':'18S','x-token':token});
   stream.on('response',h=>{if(h[':status']!==200){s.error='HTTP_'+String(h[':status']);stop('HTTP_REJECTED');}else if(h['grpc-status']!==undefined&&String(h['grpc-status'])!=='0'){s.error='GRPC_'+String(h['grpc-status']);stop('GRPC_REJECTED');}});
   stream.on('trailers',h=>{if(!reason&&String(h['grpc-status']||'0')!=='0'){s.error='GRPC_'+String(h['grpc-status']);stop('GRPC_REJECTED');}});
   stream.on('error',e=>{if(reason)return;s.error=String(e.code||'STREAM_ERROR');stop('STREAM_ERROR');});stream.on('close',()=>{if(!reason)stop('STREAM_CLOSED');});
   const decoder=new Decoder((body,arrival)=>{
    if(reason)return;s.updates++;
    let event;const decodeStart=performance.now();try{event=decodeUpdate(body);}catch{s.decodeErrors++;return;}
    if(event?.ping){stream.write(frame(field(9,field(1,1))));return;}
    if(event?.signature){
     const key=event.signature+':'+event.slot;
     if(!s.samples.has(key)){s.samples.set(key,{local:arrival.local,age:event.created===null?null:arrival.wall-event.created,decode:performance.now()-decodeStart});}
     if(s.firstValid===null){s.firstValid=arrival.local;maybeStart();}
    }
    if(s.updates>=MAX_UPDATES)stop('UPDATE_CAP');
   });
   stream.on('data',chunk=>{if(reason)return;const arrival={local:performance.now(),wall:Date.now()};s.bytes+=chunk.length;if(s.bytes>DATA_CAP){stop('DATA_CAP');return;}try{decoder.push(chunk,arrival);}catch(e){s.error=String(e.message||'FRAME_ERROR');stop('FRAME_ERROR');}});
   stream.write(frame(requestBody()));
  }catch(e){s.error=String(e.code||'CONNECTION_SETUP_FAILED');stop('CONNECTION_SETUP_FAILED');break;}
 }
 await completion;loop.disable();
 const stats=Object.fromEntries(states.map(s=>[s.name,{connectMs:Number.isFinite(s.connectMs)?Math.round(s.connectMs*1000)/1000:null,updates:s.updates,bytes:s.bytes,decodeErrors:s.decodeErrors,error:s.error,...(start===null?report(new Map(),0,0):report(s.samples,start,end))}]));
 const summary={regionHint:process.env.RENDER==='true'?'render':'unspecified',mode:dual?'dual':'single',stopReason:reason,sampleSeconds:start===null?0:(end-start)/1000,streams:stats,comparison:dual&&start!==null?compare(states[0].samples,states[1].samples,start,end):null,eventLoopDelayMs:{p95:loop.percentile(95)/1e6,max:loop.max/1e6},signaturesCreated:0,broadcasts:0,notes:'Read-only Pump transaction notifications, not independently verified executable state. Creation stamps use provider wall clocks; comparison uses one local monotonic clock.'};
 console.log('DEPLOYMENT_FEED_PROBE='+JSON.stringify(summary));return start!==null&&states.every(s=>stats[s.name].successfulPumpNotifications>0&&!s.error)?0:2;
}
module.exports={field,varint,readVarint,parse,frame,Decoder,decodeUpdate,requestBody,dist,report,compare};
if(require.main===module)run().then(code=>{process.exitCode=code;}).catch(e=>{console.error('DEPLOYMENT_FEED_PROBE_FAILED='+(/^[A-Z][A-Z0-9_]+$/.test(String(e.message))?e.message:'PROBE_ERROR'));process.exitCode=1;});
