const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const{createPaymobRequest,submitRequest,checkPaymobStartRate,setPaymobOrderId,completePaymobRequest,failPaymobRequest,requestStatus,listAdminData,reviewRequest}=require('../lib/school-code-service');
const{normalizeEgyptianMobile,startWalletPayment,processWebhook}=require('../lib/paymob-service');

class MemoryStore{
 constructor(){this.values=new Map()}
 async get(key){return this.values.get(key)??null}
 async set(key,value){this.values.set(key,value)}
 async setIfAbsent(key,value){if(this.values.has(key))return false;this.values.set(key,value);return true}
 async delete(key){this.values.delete(key)}
 async increment(key,ttl){
  const now=Date.now(),current=this.values.get(key),active=ttl&&current&&typeof current==='object'&&current.resetAt>now;
  const count=active?current.count+1:(Number(current)||0)+1;
  this.values.set(key,ttl?{count,resetAt:active?current.resetAt:now+ttl*1000}:count);return count;
 }
 async addMember(key,value){const members=new Set(this.values.get(key)||[]);members.add(String(value));this.values.set(key,[...members])}
 async removeMember(key,value){this.values.set(key,(this.values.get(key)||[]).filter(item=>item!==String(value)))}
 async members(key){return this.values.get(key)||[]}
 async getMany(keys){return keys.map(key=>this.values.get(key)??null)}
}

const school={dir:'الدقهلية',adm:'إدارة أخرى',sch:'مدرسة تجريبية',level:'ثانوي',head:'مدير المدرسة'};
const env={PAYMOB_API_KEY:'test-api-key',PAYMOB_WALLET_INTEGRATION_ID:'123456',PAYMOB_HMAC_SECRET:'test-hmac-secret',APP_BASE_URL:'https://example.test'};
const hmacFields=[
 'amount_cents','created_at','currency','error_occured','has_parent_transaction','id',
 'integration_id','is_3d_secure','is_auth','is_capture','is_refunded','is_standalone_payment',
 'is_voided','order.id','owner','pending','source_data.pan','source_data.sub_type',
 'source_data.type','success'
];

function sign(obj){
 const value=hmacFields.map(field=>field.split('.').reduce((result,key)=>result&&result[key]!==undefined?result[key]:'',obj)).map(String).join('');
 return crypto.createHmac('sha512',env.PAYMOB_HMAC_SECRET).update(value).digest('hex');
}

function successfulPayment(request){
 return{
  amount_cents:5000,created_at:'2026-12-19T10:00:00.000Z',currency:'EGP',error_occured:false,
  has_parent_transaction:false,id:123456789,integration_id:123456,is_3d_secure:false,is_auth:false,
  is_capture:false,is_refunded:false,is_standalone_payment:true,is_voided:false,
  order:{id:987654,merchant_order_id:request.requestId},owner:123456,pending:false,
  source_data:{pan:'1234',sub_type:'WALLET',type:'wallet'},success:true
 };
}

test('missing Paymob server settings are named before creating a request',async()=>{
 const store=new MemoryStore();
 await assert.rejects(startWalletPayment(store,{school,phone:'01012345678'},{},async()=>{}),error=>
  error.status===503&&error.code==='PAYMOB_CONFIG'&&error.message.includes('PAYMOB_API_KEY')&&error.message.includes('APP_BASE_URL')
 );
 assert.equal(store.values.size,0);
});

test('Egyptian wallet numbers normalize to international format',()=>{
 assert.equal(normalizeEgyptianMobile('010 1234 5678'),'+201012345678');
 assert.equal(normalizeEgyptianMobile('+20 1012345678'),'+201012345678');
 assert.equal(normalizeEgyptianMobile('01112345678'),'+201112345678');
 assert.throws(()=>normalizeEgyptianMobile('02012345678'),{status:400});
});

test('Paymob wallet starts are rate limited per client IP',async()=>{
 const store=new MemoryStore();
 for(let attempt=0;attempt<5;attempt++)await checkPaymobStartRate(store,'203.0.113.8');
 await assert.rejects(checkPaymobStartRate(store,'203.0.113.8'),{status:429});
 await checkPaymobStartRate(store,'203.0.113.9');
});

test('Paymob wallet checkout sends the fixed amount and returns a trusted confirmation URL',async()=>{
 const store=new MemoryStore(),calls=[];
 const responses=[
  {token:'auth-token'},
  {id:123},
  {token:'payment-token'},
  {redirect_url:'https://accept.paymob.com/api/acceptance/iframes/123?payment_token=secret'}
 ];
 const fetchImpl=async(url,options)=>{
  calls.push({url,body:JSON.parse(options.body)});
  return{ok:true,json:async()=>responses[calls.length-1]};
 };
 const result=await startWalletPayment(store,{school,phone:'01012345678'},env,fetchImpl);
 assert.equal(result.redirectUrl,'https://accept.paymob.com/api/acceptance/iframes/123?payment_token=secret');
 assert.equal(calls[0].url,'https://accept.paymob.com/api/auth/tokens');
 assert.equal(calls[1].body.amount_cents,5000);
 assert.equal(calls[2].body.integration_id,123456);
 assert.equal(calls[3].body.source.identifier,'+201012345678');
 assert.deepEqual(await requestStatus(store,result.token),{status:'pending',code:null,paymentMethod:'paymob'});
});

test('Paymob wallet request is approved only from a signed successful payment',async()=>{
 const store=new MemoryStore(),request=await createPaymobRequest(store,{school,phone:'01012345678'});
 const obj=successfulPayment(request);
 await setPaymobOrderId(store,request.requestId,obj.order.id);
 obj.order.merchant_order_id='untrusted-value';
 const result=await processWebhook(store,{obj,hmac:sign(obj)},env);
 assert.equal(result.status,'approved');
 assert.match(result.code,/^\d{4}$/);
 assert.equal((await requestStatus(store,request.token)).paymentMethod,'paymob');
 assert.equal((await listAdminData(store)).pending.length,0);
 await assert.rejects(reviewRequest(store,request.requestId,'approve'),{status:409});
});

test('Paymob webhook rejects a tampered payment and does not issue a code',async()=>{
 const store=new MemoryStore(),request=await createPaymobRequest(store,{school:{...school,sch:'مدرسة أخرى'}});
 const obj=successfulPayment(request),hmac=sign(obj);
 await setPaymobOrderId(store,request.requestId,obj.order.id);
 obj.amount_cents=1;
 await assert.rejects(processWebhook(store,{obj,hmac},env),{status:401});
 assert.deepEqual(await requestStatus(store,request.token),{status:'pending',code:null,paymentMethod:'paymob'});
 assert.equal((await listAdminData(store)).codes.every(record=>record.active===false),true);
});

test('Paymob cannot approve the wrong amount or reuse a transaction id',async()=>{
 const store=new MemoryStore(),request=await createPaymobRequest(store,{school});
 await assert.rejects(completePaymobRequest(store,request.requestId,{id:'123456789',amountCents:1,currency:'EGP'}),{status:409});
 await completePaymobRequest(store,request.requestId,{id:'123456789',amountCents:5000,currency:'EGP'});
 const otherRequest=await createPaymobRequest(store,{school:{...school,sch:'مدرسة أخرى'}});
 await assert.rejects(completePaymobRequest(store,otherRequest.requestId,{id:'123456789',amountCents:5000,currency:'EGP'}),{status:409});
});

test('failed Paymob payment stays unapproved and releases the school payment lock',async()=>{
 const store=new MemoryStore(),request=await createPaymobRequest(store,{school});
 await failPaymobRequest(store,request.requestId,'123456789');
 assert.deepEqual(await requestStatus(store,request.token),{status:'failed',code:null,paymentMethod:'paymob'});
 const retry=await createPaymobRequest(store,{school});
 assert.equal(retry.status,'pending');
 assert.equal((await listAdminData(store)).codes.every(record=>record.active===false),true);
});

test('manual transfer requests cannot race an active Paymob checkout',async()=>{
 const store=new MemoryStore();
 await createPaymobRequest(store,{school});
 await assert.rejects(submitRequest(store,{school,reference:'OLD-1234'}),{status:409});
});

test('expired Paymob requests can be retried without leaving a stale pending status',async()=>{
 const store=new MemoryStore(),request=await createPaymobRequest(store,{school});
 const record=await store.get('rasd1:school-codes:request:'+request.requestId);
 record.createdAt=new Date(Date.now()-31*60*1000).toISOString();
 await store.set('rasd1:school-codes:request:'+request.requestId,record);
 assert.deepEqual(await requestStatus(store,request.token),{status:'failed',code:null,paymentMethod:'paymob'});
 assert.equal((await createPaymobRequest(store,{school})).status,'pending');
});
